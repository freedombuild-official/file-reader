import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Readable } from "node:stream";
import { test } from "node:test";
import { ExternalPreviews } from "../server/externalPreview.js";
import { deliveryReferences } from "../server/deliveryReferences.js";
import { publicAddress, publicURL, readPublic, type Transport } from "../server/publicHttps.js";
import { didPattern, findEmbed } from "../web/reader-markdown.js";

const origin = "https://public.example.org";
const png = Buffer.from("89504e470d0a1a0a", "hex");
function response() { return new ServerResponse(new IncomingMessage(new Socket())); }
function reply(content: string | Buffer, type = "text/html", statusCode = 200, headers = {}) {
  return Object.assign(Readable.from([Buffer.from(content)]), {
    statusCode, headers: { "content-type": type, ...headers },
  }) as unknown as IncomingMessage;
}
function mock(connect: Transport["connect"]): Transport {
  return { addresses: async () => ["127.0.0.1", "93.184.216.34"], connect };
}

test("preview targets require public HTTPS with no credentials, literal IP, private suffix or special network", () => {
  for (const value of ["http://example.org", "https://example.org:8080/", "https://u:p@example.org", "https://@example.org",
    "https://localhost", "https://x.local.", "https://x.internal", "https://home.arpa", "https://machine.home.arpa",
    "https://127.1", "https://0x7f000001", "https://[::1]", "file:///index", "//example.org", "https://example.org/a\nb",
    "https://example.org/\\a", origin + "/" + "a".repeat(4096)]) {
    assert.equal(publicURL(value), null, value);
  }
  assert.equal(publicURL(origin + ":443/abc?q=1#frag")?.href, origin + "/abc?q=1");
  assert.equal(publicURL("https://例え.テスト/頁")?.hostname, "xn--r8jz45g.xn--zckzah");
  for (const ip of ["0.0.0.0", "127.0.0.1", "10.1.2.3", "192.168.1.2", "172.31.0.2", "169.254.1.2", "100.64.0.1",
    "192.0.2.1", "198.19.1.2", "224.0.0.1", "255.255.255.255", "::1", "::ffff:127.0.0.1", "fe80::1", "fd00::1",
    "2001::1", "2001:db8::1", "2002::1", "3fff::1", "2606:4700::1%en0"]) assert.equal(publicAddress(ip), false, ip);
  assert(publicAddress("8.8.8.8"));
  assert(publicAddress("2606:4700:4700::1111"));
});

test("each redirect and thumbnail is resolved and pinned, and metadata is limited to head", async () => {
  const calls: string[] = [];
  const service = new ExternalPreviews(true, mock(async (url, ip) => {
    assert.equal(ip, "93.184.216.34");
    calls.push(url.href);
    if (url.pathname === "/") return reply("", "text/html", 302, { location: "https://other.example.org/page" });
    if (url.pathname === "/photo.png") return reply(png, "image/png");
    return reply('<html><head><script>const s = \'<meta property="og:title" content="ignored">\'</script>'
      + '<template><meta property="og:title" content="ignored"></template>'
      + '<meta property="og:title" content=" 一覧 &amp;  &lt;em&gt; "><meta name="og:site_name" content="資料">'
      + '<meta property="og:image" content="./photo.png"></head><body><meta property="og:description" content="ignored">');
  }));
  const first = await service.read("link", origin + "#first", response());
  assert.deepEqual(first, { title: "一覧 & <em>", description: undefined, siteName: "資料", image: "data:image/png;base64," + png.toString("base64") });
  assert.equal(await service.read("link", origin, response()), first);
  assert.deepEqual(calls, [origin + "/", "https://other.example.org/page", "https://other.example.org/photo.png"]);
});

test("private destinations after a redirect or in og:image are not contacted", async () => {
  let calls = 0;
  const service = new ExternalPreviews(true, {
    addresses: async host => host.startsWith("public.") ? ["93.184.216.34"] : ["192.168.0.4"],
    connect: async (url) => {
      calls++;
      if (url.pathname === "/redirect") return reply("", "", 301, { location: "https://private.example.org/" });
      return reply('<meta property="og:description" content="summary"><meta property="og:image" content="https://private.example.org/p.png">');
    },
  });
  assert.equal(await service.read("link", origin + "/redirect", response()), null);
  const partial = await service.read("link", origin, response());
  assert.equal(partial?.description, "summary");
  assert.equal(partial?.image, undefined);
  assert.equal(calls, 2);
});

test("oversize, wrong type, no metadata, network failures and redirection loops fall back safely", async () => {
  let count = 0;
  const service = new ExternalPreviews(true, mock(async (url) => {
    count++;
    switch (url.pathname) {
      case "/loop": return reply("", "", 307, { location: "/loop" });
      case "/wrong": return reply("<script>inactive</script>", "image/png");
      case "/large": return reply(png, "image/png", 200, { "content-length": 8388609 });
      case "/long": return reply(" ".repeat(524288) + '<meta property="og:title" content="skipped">');
      case "/no": return reply("<title>Only a title</title>");
      default: throw new Error("network unavailable");
    }
  }));
  assert.equal(await service.read("link", origin + "/loop", response()), null);
  assert.equal(count, 5);
  for (const key of ["wrong", "large", "long", "no", "unreachable", "unreachable"]) {
    const kind = ["wrong", "large"].includes(key) ? "image" : "link";
    assert.equal(await service.read(kind, origin + "/" + key, response()), null);
  }
  assert.equal(count, 10);
});

test("image cache evicts older entries by encoded size and resets on opt-out", async () => {
  const image = Buffer.alloc(7 * 1024 * 1024);
  png.copy(image);
  let fetches = 0;
  const service = new ExternalPreviews(true, mock(async () => {
    fetches++;
    return reply(image, "image/png");
  }));
  const read = (id: number) => service.read("image", origin + "/" + id, response());
  for (const id of [1, 2, 3, 4, 4, 1]) assert((await read(id))?.image);
  assert.equal(fetches, 5);
  service.setEnabled(false);
  service.setEnabled(true);
  await read(1);
  assert.equal(fetches, 6);
});

test("timeout interrupts waiting, concurrent callers share requests, disabling cancels and clears the cache", async () => {
  const queued: AbortSignal[] = [];
  const delayed = mock(async (_url, _address, signal) => {
    queued.push(signal);
    return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const timer = setTimeout(() => {}, 500);
  try {
    await assert.rejects(readPublic(new URL(origin), AbortSignal.timeout(30), new Set(["text/html"]), 4096, delayed),
      { name: "TimeoutError" });
  } finally { clearTimeout(timer); }
  const service = new ExternalPreviews(true, delayed);
  const reqs = Array.from({ length: 6 }, (_, i) => service.read("link", origin + "/" + i, response()));
  reqs.push(service.read("link", origin + "/0", response()));
  await assert.rejects(service.read("link", origin + "/7", response()), { status: 503 });
  assert.equal(queued.length, 7);
  service.setEnabled(false);
  assert.deepEqual(await Promise.all(reqs), Array(7).fill(null));
  assert(queued.every((signal) => signal.aborted));
  await assert.rejects(service.read("link", origin, response()), { status: 403 });
});

test("YouTube variants, time formats and provider host boundaries", () => {
  const id = "M7lc1UVf-VE";
  for (const [path, start] of [
    ["www.youtube.com/watch?v=" + id + "&t=43s&autoplay=1", "43"],
    ["youtu.be/" + id + "#t=1h2m3s", "3723"], ["youtube.com/shorts/" + id, null],
    ["m.youtube.com/live/" + id + "?start=80", "80"], ["www.youtube-nocookie.com/embed/" + id, null],
    ["youtube.com/embed/" + id + "?t=bad", null],
  ]) {
    const item = findEmbed("https://" + path);
    assert.equal(item?.src?.origin, "https://www.youtube-nocookie.com");
    assert.equal(item?.src?.pathname, "/embed/" + id);
    assert.equal(item?.src?.searchParams.get("start"), start);
    assert.equal(item?.src?.searchParams.has("autoplay"), false);
  }
  for (const path of ["youtube.com/watch?v=too-short", "youtube.com.example.org/watch?v=" + id,
    "x.com/profile", "twitter.com/profile/status/abc", "x.com:444/demo/status/12", "bsky.app/profile/emilyliu.me",
    "bsky.app/profile/not-a-handle/post/abcdef", "x.com/demo/status/12/edit"]) {
    assert.equal(findEmbed("https://" + path), null);
  }
  for (const path of ["twitter.com/i/status/123", "x.com/i/web/status/12", "mobile.x.com/user/status/1234/photo/1"]) {
    assert.equal(findEmbed("https://" + path)?.provider, "X");
  }
});

test("Bluesky handle resolution is validated, direct DIDs need no lookup", async () => {
  const did = "did:plc:vjug55kidv6sye7ykr5faxxn";
  assert(didPattern.test(did));
  let count = 0;
  const service = new ExternalPreviews(true, mock(async (url) => {
    count++;
    assert.equal(url.origin, "https://public.api.bsky.app");
    assert.equal(url.pathname, "/xrpc/com.atproto.identity.resolveHandle");
    return reply(JSON.stringify({ did: url.searchParams.get("handle") === "example.org" ? did : "invalid" }), "application/json");
  }));
  for (const actor of [did, "example.org", "bad.example.org"]) {
    const result = await service.read("embed", "https://bsky.app/profile/" + actor + "/post/3jzn6g7ixgq2y", response());
    assert.equal(result?.did, actor === "bad.example.org" ? undefined : did);
  }
  assert.equal(count, 2);
});

test("Delivery authorizes only references present in the rendered Markdown", () => {
  const items = deliveryReferences([
    "---", origin + "/header", "---", "", origin + "/card", "", "[ref][id]", "", "[id]: " + origin + "/reference",
    "", "inline [link](" + origin + "/in-text)", "", "![alt](" + origin + "/asset.png)", "",
    "> link [post](https://twitter.com/test/status/123)", "", "<!-- " + origin + "/comment -->", "",
    "    " + origin + "/code", "", "\x60" + origin + "/literal\x60", "", "~~~", origin + "/fenced", "~~~", "",
    '<iframe src="https://youtube.com/embed/M7lc1UVf-VE"></iframe>', "",
    '<figure><img src="' + origin + '/fig.png"></figure>', "",
    '<blockquote class="twitter-tweet"><a href="https://x.com/earlier/status/1">text</a>'
      + '<p><a href="https://x.com/author/status/2">date</a></p></blockquote>',
  ].join("\n"));
  assert.deepEqual(items, new Set(["link " + origin + "/card", "link " + origin + "/reference",
    "image " + origin + "/asset.png", "embed https://x.com/test/status/123", "embed https://www.youtube.com/watch?v=M7lc1UVf-VE",
    "image " + origin + "/fig.png", "embed https://x.com/author/status/2"]));
});
