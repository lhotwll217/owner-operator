// Peer-edge validation of a package-lock.json the way npm 10's `npm ci` reads it: every peer a
// locked package declares must resolve up its node_modules chain to a version npm accepts, and a
// required peer must be present at all. Ranges are evaluated with the `semver` package npm itself
// uses (loose, as Arborist's dep-valid check does), so `^0`, prereleases, and every range form
// behave as npm 10 does.
import { createRequire } from "node:module";

const semver = createRequire(import.meta.url)("semver") as {
  satisfies(version: string, range: string, options?: { loose?: boolean }): boolean;
};

export interface LockPackage {
  version?: string;
  link?: boolean;
  resolved?: string;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

export interface Lockfile {
  packages: Record<string, LockPackage>;
}

export type Overrides = { [key: string]: string | Overrides };

function satisfies(version: string, range: string): boolean {
  return semver.satisfies(version, range, { loose: true });
}

/** `name`, `name@spec`, `@scope/name`, or `@scope/name@spec` → name and optional spec. */
function parseOverrideKey(key: string): { name: string; spec: string | null } {
  const at = key.indexOf("@", key.startsWith("@") ? 1 : 0);
  return at === -1 ? { name: key, spec: null } : { name: key.slice(0, at), spec: key.slice(at + 1) || null };
}

interface OverrideRule {
  target: string;
  /** Enclosing override keys, outermost first; empty for a top-level override. */
  scopes: Array<{ name: string; spec: string | null }>;
}

function overrideRules(overrides: Overrides | undefined): OverrideRule[] {
  const rules: OverrideRule[] = [];
  const walk = (node: Overrides, scopes: OverrideRule["scopes"]) => {
    for (const [key, value] of Object.entries(node)) {
      if (key === ".") continue;
      const parsed = parseOverrideKey(key);
      if (typeof value === "string" || typeof value["."] === "string") rules.push({ target: parsed.name, scopes });
      if (typeof value === "object") walk(value, [...scopes, parsed]);
    }
  };
  if (overrides) walk(overrides, []);
  return rules;
}

function packageNameOf(pkgPath: string): string | null {
  const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(pkgPath);
  return match?.[1] ?? null;
}

/** The locked package at `pkgPath` and every package whose node_modules it is nested inside. */
function ancestry(packages: Record<string, LockPackage>, pkgPath: string): Array<{ name: string; version?: string }> {
  const out: Array<{ name: string; version?: string }> = [];
  for (let dir = pkgPath; dir;) {
    const name = packageNameOf(dir);
    if (name) out.push({ name, version: packages[dir]?.version });
    const idx = dir.lastIndexOf("/node_modules/");
    dir = idx === -1 ? "" : dir.slice(0, idx);
  }
  return out;
}

function isOverridden(rules: readonly OverrideRule[], packages: Record<string, LockPackage>, pkgPath: string, peer: string): boolean {
  const chain = ancestry(packages, pkgPath);
  return rules.some((rule) => rule.target === peer && rule.scopes.every((scope) =>
    chain.some((ancestor) => ancestor.name === scope.name &&
      (scope.spec === null || ancestor.version === undefined || satisfies(ancestor.version, scope.spec)))));
}

function resolvePeer(packages: Record<string, LockPackage>, pkgPath: string, peer: string): { path: string; version?: string } | null {
  let dir = pkgPath;
  while (true) {
    const candidate = dir ? `${dir}/node_modules/${peer}` : `node_modules/${peer}`;
    const found = packages[candidate];
    if (found) {
      // A workspace link carries no version; the version lives on the linked target.
      const target = found.link && found.resolved ? packages[found.resolved] : found;
      return { path: candidate, version: target?.version };
    }
    if (!dir) return null;
    const idx = dir.lastIndexOf("/node_modules/");
    dir = idx === -1 ? "" : dir.slice(0, idx);
  }
}

export function findUnsatisfiedPeerConflicts(lock: Lockfile, overrides?: Overrides): string[] {
  const rules = overrideRules(overrides);
  const conflicts: string[] = [];
  for (const [pkgPath, entry] of Object.entries(lock.packages)) {
    if (!pkgPath || !entry.peerDependencies) continue;
    for (const [peer, range] of Object.entries(entry.peerDependencies)) {
      if (isOverridden(rules, lock.packages, pkgPath, peer)) continue;
      const optional = entry.peerDependenciesMeta?.[peer]?.optional === true;
      const resolved = resolvePeer(lock.packages, pkgPath, peer);
      if (!resolved) {
        // An absent optional peer is valid; an absent required peer is `Missing: … from lock file`.
        if (!optional) conflicts.push(`${pkgPath} requires peer ${peer}@${range}, but the lockfile has no ${peer}`);
        continue;
      }
      if (!resolved.version) {
        conflicts.push(`${pkgPath} expects peer ${peer}@${range}, but ${resolved.path} has no version`);
        continue;
      }
      if (!satisfies(resolved.version, range)) {
        conflicts.push(
          `${pkgPath} expects ${optional ? "optional peer" : "peer"} ${peer}@${range}, but resolves ${resolved.path}@${resolved.version}`,
        );
      }
    }
  }
  return conflicts;
}
