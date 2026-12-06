// Unit: verify package-lock.json satisfies every resolved peerDependencies range (including
// optional peers) so `npm ci` on Node 22 / npm 10 never fails after a local npm 11 install
// prunes a nested peer entry (e.g. mongoose/node_modules/gcp-metadata).
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../src/shared/repo-root";

interface LockPackage {
  version?: string;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

interface Lockfile {
  packages: Record<string, LockPackage>;
}

type Overrides = Record<string, string | Record<string, string>>;

type Semver = readonly [major: number, minor: number, patch: number];

function parseVersion(raw: string): Semver | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(raw.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function cmp(a: Semver, b: Semver): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function satisfiesComparator(version: Semver, token: string): boolean {
  if (token === "*" || token === "x" || token === "X" || token === "") return true;
  const opMatch = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token.trim());
  if (!opMatch) return false;
  const op = opMatch[1] ?? "=";
  const raw = opMatch[2]!.trim();
  const parts = raw.split(".");
  const major = parts[0] === "x" || parts[0] === "X" || parts[0] === "*" ? null : Number(parts[0]);
  const minor = parts[1] === undefined || parts[1] === "x" || parts[1] === "X" || parts[1] === "*" ? null : Number(parts[1]);
  const patch = parts[2] === undefined || parts[2] === "x" || parts[2] === "X" || parts[2] === "*" ? null : Number(parts[2].replace(/-.*$/, ""));
  if (major === null) return true;
  if (Number.isNaN(major) || (minor !== null && Number.isNaN(minor)) || (patch !== null && Number.isNaN(patch))) {
    return false;
  }
  const base: Semver = [major, minor ?? 0, patch ?? 0];
  if (op === ">=") return cmp(version, base) >= 0;
  if (op === ">") return cmp(version, base) > 0;
  if (op === "<=") {
    if (minor === null) return cmp(version, [major + 1, 0, 0]) < 0;
    if (patch === null) return cmp(version, [major, minor + 1, 0]) < 0;
    return cmp(version, base) <= 0;
  }
  if (op === "<") return cmp(version, base) < 0;
  if (op === "^") {
    if (cmp(version, base) < 0) return false;
    const upper: Semver = major > 0
      ? [major + 1, 0, 0]
      : minor !== null && minor > 0
        ? [0, minor + 1, 0]
        : [0, 0, (patch ?? 0) + 1];
    return cmp(version, upper) < 0;
  }
  if (op === "~") {
    if (cmp(version, base) < 0) return false;
    const upper: Semver = minor === null ? [major + 1, 0, 0] : [major, minor + 1, 0];
    return cmp(version, upper) < 0;
  }
  if (minor === null) return version[0] === major;
  if (patch === null) return version[0] === major && version[1] === minor;
  return cmp(version, base) === 0;
}

function satisfiesRange(versionStr: string, range: string): boolean {
  const version = parseVersion(versionStr);
  if (!version) return false;
  return range
    .split("||")
    .some((clause) => {
      const normalized = clause.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1");
      if (!normalized || normalized === "*") return true;
      const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(normalized);
      if (hyphen) {
        return satisfiesComparator(version, `>=${hyphen[1]}`) && satisfiesComparator(version, `<=${hyphen[2]}`);
      }
      return normalized.split(/\s+/).every((token) => satisfiesComparator(version, token));
    });
}

function packageNameOf(pkgPath: string): string | null {
  const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(pkgPath);
  return match?.[1] ?? null;
}

function resolvePeer(packages: Record<string, LockPackage>, pkgPath: string, peer: string): { path: string; pkg: LockPackage } | null {
  let dir = pkgPath;
  while (true) {
    const candidate = dir ? `${dir}/node_modules/${peer}` : `node_modules/${peer}`;
    const found = packages[candidate];
    if (found) return { path: candidate, pkg: found };
    if (!dir) return null;
    const idx = dir.lastIndexOf("/node_modules/");
    dir = idx === -1 ? "" : dir.slice(0, idx);
  }
}

function isOverridden(overrides: Overrides | undefined, pkgName: string | null, peer: string): boolean {
  if (!overrides) return false;
  if (typeof overrides[peer] === "string") return true;
  if (!pkgName) return false;
  const scoped = overrides[pkgName];
  return typeof scoped === "object" && scoped !== null && typeof scoped[peer] === "string";
}

function findUnsatisfiedPeerConflicts(lock: Lockfile, overrides?: Overrides): string[] {
  const conflicts: string[] = [];
  for (const [pkgPath, entry] of Object.entries(lock.packages)) {
    if (!pkgPath || !entry.peerDependencies) continue;
    const pkgName = packageNameOf(pkgPath);
    for (const [peer, range] of Object.entries(entry.peerDependencies)) {
      if (isOverridden(overrides, pkgName, peer)) continue;
      const resolved = resolvePeer(lock.packages, pkgPath, peer);
      if (!resolved?.pkg.version) continue;
      if (!satisfiesRange(resolved.pkg.version, range)) {
        const kind = entry.peerDependenciesMeta?.[peer]?.optional ? "optional peer" : "peer";
        conflicts.push(
          `${pkgPath} expects ${kind} ${peer}@${range}, but resolves ${resolved.path}@${resolved.pkg.version}`,
        );
      }
    }
  }
  return conflicts;
}

// Self-check: pruning a nested optional peer (the npm 11 regression) must be caught.
const syntheticConflict = findUnsatisfiedPeerConflicts({
  packages: {
    "node_modules/gcp-metadata": { version: "8.1.2" },
    "node_modules/mongoose/node_modules/mongodb": {
      version: "7.2.0",
      peerDependencies: { "gcp-metadata": "^7.0.1" },
      peerDependenciesMeta: { "gcp-metadata": { optional: true } },
    },
  },
});
assert.equal(syntheticConflict.length, 1, "pruned nested optional peer must report one conflict");
assert.match(syntheticConflict[0]!, /gcp-metadata@\^7\.0\.1.*8\.1\.2/);

const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { overrides?: Overrides };
const lock = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8")) as Lockfile;
const conflicts = findUnsatisfiedPeerConflicts(lock, pkg.overrides);

assert.deepEqual(
  conflicts,
  [],
  `package-lock.json has peer-resolution conflicts that break \`npm ci\` on Node 22 / npm 10:\n` +
    conflicts.map((line) => `  - ${line}`).join("\n") +
    `\nFix: regenerate the lockfile with npm 10 (npx npm@10 install --package-lock-only).`,
);

process.stdout.write("ok — lockfile-npm10: package-lock.json satisfies every resolved peer dependency\n");
