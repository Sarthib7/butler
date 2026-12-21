import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AuthorityGrant, AuthoritySnapshot, GrantTier } from "../core/kernel.js";
import { publicToolSpecs } from "../tools/registry.js";

const STORE_VERSION = 1;
export const AUTHORITY_SEED_VERSION = 1;

export interface StoredGrant extends AuthorityGrant {
  source: "default" | "user";
  createdAt: number;
}

export interface StoredAuthoritySnapshot extends AuthoritySnapshot {
  seededVersion: number;
  grants: StoredGrant[];
}

interface AuthorityFile {
  version: 1;
  revision: number;
  autoT2: boolean;
  seededVersion: number;
  grants: StoredGrant[];
}

export interface AddGrantResult {
  grant: StoredGrant;
  created: boolean;
  snapshot: StoredAuthoritySnapshot;
}

export interface RevokeGrantResult {
  revoked: boolean;
  snapshot: StoredAuthoritySnapshot;
}

function isGrantTier(value: unknown): value is GrantTier {
  return value === "T1" || value === "T2";
}

function cloneSnapshot(file: AuthorityFile): StoredAuthoritySnapshot {
  return {
    revision: file.revision,
    autoT2: file.autoT2,
    seededVersion: file.seededVersion,
    grants: file.grants.map((grant) => ({ ...grant })),
  };
}

function defaultGrant(tool: string): StoredGrant {
  return {
    id: `default:T1:${tool}`,
    tool,
    tier: "T1",
    source: "default",
    createdAt: 0,
  };
}

function seedFile(): AuthorityFile {
  const tools = publicToolSpecs()
    .filter((tool) => tool.tier === "T1")
    .map((tool) => defaultGrant(tool.name));
  return {
    version: STORE_VERSION,
    revision: 0,
    autoT2: true,
    seededVersion: AUTHORITY_SEED_VERSION,
    grants: tools,
  };
}

function validateGrant(value: unknown, index: number): StoredGrant {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`grant ${index} must be an object`);
  const grant = value as Record<string, unknown>;
  if (typeof grant.id !== "string" || !grant.id || grant.id.length > 200) throw new Error(`grant ${index} has an invalid id`);
  if (typeof grant.tool !== "string" || !grant.tool || grant.tool.length > 200) throw new Error(`grant ${index} has an invalid tool`);
  if (!isGrantTier(grant.tier)) throw new Error(`grant ${index} has an invalid tier`);
  if (grant.source !== "default" && grant.source !== "user") throw new Error(`grant ${index} has an invalid source`);
  if (typeof grant.createdAt !== "number" || !Number.isFinite(grant.createdAt)) throw new Error(`grant ${index} has an invalid createdAt`);
  return {
    id: grant.id,
    tool: grant.tool,
    tier: grant.tier,
    source: grant.source,
    createdAt: grant.createdAt,
  };
}

function parseFile(raw: unknown): AuthorityFile {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("store must be an object");
  const data = raw as Record<string, unknown>;
  if (data.version !== STORE_VERSION) throw new Error("unsupported store version");
  if (typeof data.revision !== "number" || !Number.isInteger(data.revision) || data.revision < 0) throw new Error("revision must be a non-negative integer");
  if (typeof data.autoT2 !== "boolean") throw new Error("autoT2 must be a boolean");
  if (typeof data.seededVersion !== "number" || !Number.isInteger(data.seededVersion) || data.seededVersion < 0) throw new Error("seededVersion must be a non-negative integer");
  if (!Array.isArray(data.grants)) throw new Error("grants must be an array");
  const grants = data.grants.map(validateGrant);
  const ids = new Set<string>();
  const scopes = new Set<string>();
  for (const grant of grants) {
    if (ids.has(grant.id)) throw new Error(`duplicate grant id ${grant.id}`);
    ids.add(grant.id);
    const scope = `${grant.tier}:${grant.tool}`;
    if (scopes.has(scope)) throw new Error(`duplicate grant scope ${scope}`);
    scopes.add(scope);
  }
  return {
    version: STORE_VERSION,
    revision: data.revision,
    autoT2: data.autoT2,
    seededVersion: data.seededVersion,
    grants,
  };
}

/** Daemon-owned authority store. Writes are synchronous, serialized, and atomic by rename. */
export class AuthorityStore {
  readonly filePath: string;
  private file: AuthorityFile;

  constructor(workspace: string) {
    this.filePath = path.join(workspace, ".butler", "authority.json");
    this.file = this.load();
  }

  private load(): AuthorityFile {
    if (!existsSync(this.filePath)) {
      const seeded = seedFile();
      this.persist(seeded);
      return seeded;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
    } catch (error) {
      throw new Error(`authority store is invalid: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    try {
      return parseFile(parsed);
    } catch (error) {
      throw new Error(`authority store is invalid: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  private persist(file: AuthorityFile): void {
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tempPath = path.join(dir, `.authority-${process.pid}-${randomUUID()}.tmp`);
    try {
      writeFileSync(tempPath, `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      const fd = openSync(tempPath, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tempPath, this.filePath);
      chmodSync(this.filePath, 0o600);
      try {
        const dirFd = openSync(dir, "r");
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        // Directory fsync is not supported on every filesystem; the file rename is still atomic.
      }
    } catch (error) {
      rmSync(tempPath, { force: true });
      throw error;
    }
  }

  snapshot(): StoredAuthoritySnapshot {
    return cloneSnapshot(this.file);
  }

  setAutoT2(autoT2: boolean): StoredAuthoritySnapshot {
    if (typeof autoT2 !== "boolean") throw new TypeError("autoT2 must be a boolean");
    if (this.file.autoT2 !== autoT2) {
      const next: AuthorityFile = { ...this.file, autoT2, revision: this.file.revision + 1 };
      this.persist(next);
      this.file = next;
    }
    return this.snapshot();
  }

  addGrant(tool: string, tier: string): AddGrantResult {
    if (typeof tool !== "string" || !tool || tool.length > 200) throw new TypeError("tool must be a non-empty string");
    if (!isGrantTier(tier)) throw new TypeError("tier must be T1 or T2");
    const definition = publicToolSpecs().find((candidate) => candidate.name === tool);
    if (!definition) throw new TypeError(`unknown tool: ${tool}`);
    if (definition.tier !== tier) throw new TypeError(`${tool} is ${definition.tier}, not ${tier}`);
    const existing = this.file.grants.find((grant) => grant.tool === tool && grant.tier === tier);
    if (existing) return { grant: { ...existing }, created: false, snapshot: this.snapshot() };
    const grant: StoredGrant = {
      id: randomUUID(),
      tool,
      tier,
      source: "user",
      createdAt: Date.now(),
    };
    const next: AuthorityFile = {
      ...this.file,
      revision: this.file.revision + 1,
      grants: [...this.file.grants, grant],
    };
    this.persist(next);
    this.file = next;
    return { grant: { ...grant }, created: true, snapshot: this.snapshot() };
  }

  revokeGrant(id: string): RevokeGrantResult {
    if (typeof id !== "string" || !id) throw new TypeError("grant id must be non-empty");
    const index = this.file.grants.findIndex((grant) => grant.id === id);
    if (index < 0) return { revoked: false, snapshot: this.snapshot() };
    const grants = this.file.grants.filter((grant) => grant.id !== id);
    const next: AuthorityFile = {
      ...this.file,
      revision: this.file.revision + 1,
      grants,
    };
    this.persist(next);
    this.file = next;
    return { revoked: true, snapshot: this.snapshot() };
  }
}
