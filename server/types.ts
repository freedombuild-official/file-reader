export type FileIdentity = { dev: bigint; ino: bigint };

export type RepositoryConfig = {
  root: string;
  identity: FileIdentity;
};

export type TargetRequest = {
  repo: string;
  checkout: string;
};

export type FileChange = {
  path: string;
  kind: "added" | "modified" | "deleted";
};
