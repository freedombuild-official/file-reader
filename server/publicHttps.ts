import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import type { IncomingMessage } from "node:http";

export const maxInFlight = 6;
const excluded = new BlockList();
for (const prefix of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
  "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20",
]) {
  const [address, bits] = prefix.split("/");
  excluded.addSubnet(address, Number(bits), address.includes(":") ? "ipv6" : "ipv4");
}

export function publicAddress(address: string) {
  if (isIP(address) === 4) return !excluded.check(address, "ipv4");
  return isIP(address) === 6 && /^[23][\da-f]{3}:/i.test(address) && !address.includes("%")
    && !excluded.check(address, "ipv6");
}

export function publicURL(value: string, base?: URL) {
  if (!value || value.length > 4096 || /[\\\x00-\x20\x7f]/.test(value)
      || (!base && !/^https:\/\//i.test(value)) || /^(?:https:)?\/\/[^/?#]*@/i.test(value)) return null;
  let url: URL;
  try { url = new URL(value, base); } catch { return null; }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  const host = url.hostname.replace(/\.$/, "");
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 || !/^[a-z]/.test(labels.at(-1)!)
      || labels.some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
      || /(?:^|\.)(?:localhost|local|internal|home\.arpa|onion)$/.test(host)) return null;
  url.hostname = host;
  url.hash = "";
  return url.href.length <= 4096 ? url : null;
}

let resolving = 0;
async function addresses(host: string, signal: AbortSignal) {
  // A timed out OS lookup still occupies a slot until the resolver returns.
  if (resolving >= maxInFlight) throw new Error("Resolver busy");
  resolving++;
  const found = lookup(host + ".", { all: true, order: "ipv4first" }).finally(() => { resolving--; });
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
  const results = await Promise.race([found, new Promise<never>((_, reject) => {
    timeout.addEventListener("abort", () => reject(timeout.reason), { once: true });
  })]);
  return results.map(({ address }) => address);
}

function connect(url: URL, address: string, signal: AbortSignal): Promise<IncomingMessage> {
  // Connect directly to the checked IP. Preserve the DNS name for HTTP Host, SNI and TLS verification.
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: address, port: 443, servername: url.hostname, rejectUnauthorized: true, minVersion: "TLSv1.2",
      path: url.pathname + url.search, method: "GET", agent: false, signal,
      headers: {
        Host: url.hostname, "User-Agent": "FileReader/1", "Accept-Encoding": "identity", Connection: "close",
        Accept: "text/html,application/xhtml+xml,image/*,application/json",
      },
    }, resolve);
    req.setTimeout(2000, () => req.destroy(new Error("Connection timed out")));
    req.once("error", reject);
    req.end();
  });
}

export type Transport = { addresses: typeof addresses; connect: typeof connect };
export type Resource = { url: URL; type: string; bytes: Buffer; contentType: string };
const network: Transport = { addresses, connect };

export async function readPublic(url: URL, signal: AbortSignal, accept: ReadonlySet<string>, limit: number,
    transport = network, headOnly = false): Promise<Resource | null> {
  for (let hop = 0; hop <= 4; hop++) {
    signal.throwIfAborted();
    const candidates = await transport.addresses(url.hostname, signal);
    let response: IncomingMessage | undefined;
    for (const address of new Set(candidates)) {
      if (!publicAddress(address)) continue;
      signal.throwIfAborted();
      try { response = await transport.connect(url, address, signal); break; }
      catch { signal.throwIfAborted(); }
    }
    if (!response) return null;
    try {
      const { headers, statusCode } = response;
      if ([301, 302, 303, 307, 308].includes(statusCode ?? 0)) {
        const next = publicURL(headers.location ?? "", url);
        if (!next) return null;
        url = next;
        continue;
      }
      const contentType = headers["content-type"] ?? "";
      const type = contentType.split(";")[0].trim().toLowerCase();
      if (statusCode !== 200 || !accept.has(type) || (headers["content-encoding"] ?? "identity").toLowerCase() !== "identity"
          || (!headOnly && Number(headers["content-length"]) > limit)) return null;
      let count = 0;
      const chunks: Buffer[] = [];
      for await (const part of response) {
        signal.throwIfAborted();
        const chunk: Buffer = part;
        if (!headOnly && count + chunk.length > limit) return null;
        chunks.push(chunk.subarray(0, limit - count));
        count += chunk.length;
        if (headOnly && (count >= limit || /<\/head\s*>/i.test(chunk.toString("latin1")))) break;
      }
      signal.throwIfAborted();
      return { url, type, contentType, bytes: Buffer.concat(chunks) };
    } finally { response.destroy(); }
  }
  return null;
}
