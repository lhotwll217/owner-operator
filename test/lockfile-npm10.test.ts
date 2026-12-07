// Unit: package-lock.json satisfies every peer edge the way npm 10 checks it, so `npm ci` on
// Node 22 / npm 10 never fails after a local npm 11 install prunes a nested optional peer
// (mongoose/node_modules/gcp-metadata, seven times in this repo's history). The fixtures pin
// both directions: the guard fails what npm 10 rejects and passes what npm 10 accepts.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "../src/shared/repo-root";
import { findUnsatisfiedPeerConflicts, type Lockfile, type Overrides } from "./lockfile-peers";

const check = (packages: Lockfile["packages"], overrides?: Overrides) =>
  findUnsatisfiedPeerConflicts({ packages: { "": {}, ...packages } }, overrides);

// The weed: npm 11 prunes the nested optional peer, so resolution climbs to the hoisted 8.x.
const pruned = check({
  "node_modules/gcp-metadata": { version: "8.1.2" },
  "node_modules/mongoose/node_modules/mongodb": {
    version: "7.2.0",
    peerDependencies: { "gcp-metadata": "^7.0.1" },
    peerDependenciesMeta: { "gcp-metadata": { optional: true } },
  },
});
assert.equal(pruned.length, 1, "pruned nested optional peer must report one conflict");
assert.match(pruned[0]!, /gcp-metadata@\^7\.0\.1.*8\.1\.2/);

// The npm 10 lockfile for the same tree keeps the nested 7.x entry and passes.
assert.deepEqual(check({
  "node_modules/gcp-metadata": { version: "8.1.2" },
  "node_modules/mongoose/node_modules/gcp-metadata": { version: "7.0.1" },
  "node_modules/mongoose/node_modules/mongodb": {
    version: "7.2.0",
    peerDependencies: { "gcp-metadata": "^7.0.1" },
    peerDependenciesMeta: { "gcp-metadata": { optional: true } },
  },
}), []);

// `^0` admits every 0.x (npm 10 generated and installed this tree).
assert.deepEqual(check({
  "node_modules/provider": { version: "0.5.0" },
  "node_modules/consumer": { version: "1.0.0", peerDependencies: { provider: "^0" } },
}), []);

// A prerelease does not satisfy a release range.
assert.equal(check({
  "node_modules/gcp-metadata": { version: "7.0.1-beta.0" },
  "node_modules/mongodb": { version: "7.2.0", peerDependencies: { "gcp-metadata": "^7.0.1" } },
}).length, 1);

// A required peer missing from the lock fails; a missing optional peer is valid.
assert.match(check({
  "node_modules/consumer": { version: "1.0.0", peerDependencies: { semver: "^7" } },
}).join("\n"), /requires peer semver@\^7/);
assert.deepEqual(check({
  "node_modules/consumer": {
    version: "1.0.0",
    peerDependencies: { semver: "^7" },
    peerDependenciesMeta: { semver: { optional: true } },
  },
}), []);

// A workspace link resolves to its target's version, in both directions.
const workspace = (range: string) => check({
  "packages/core": { version: "0.0.0" },
  "node_modules/@owner-operator/core": { link: true, resolved: "packages/core" },
  "node_modules/plugin": { version: "1.0.0", peerDependencies: { "@owner-operator/core": range } },
});
assert.deepEqual(workspace("*"), []);
assert.equal(workspace("^1").length, 1);

// Overrides: a scoped override silences the peer only inside its scope, whether the key is a
// bare name or `name@spec` (npm 10 accepts both against an unchanged lockfile).
const overridden = {
  "node_modules/pi-tool-display": { version: "0.5.0" },
  "node_modules/@earendil-works/pi-tui": { version: "1.7.0" },
  "node_modules/pi-tool-display/node_modules/widget": {
    version: "1.0.0",
    peerDependencies: { "@earendil-works/pi-tui": "^0.9.0" },
  },
};
const scoped = (key: string): Overrides => ({ [key]: { "@earendil-works/pi-tui": "$@earendil-works/pi-tui" } });
assert.equal(check(overridden).length, 1, "without the override the stale peer is reported");
assert.deepEqual(check(overridden, scoped("pi-tool-display")), []);
assert.deepEqual(check(overridden, scoped("pi-tool-display@0.5.0")), []);
assert.equal(check(overridden, scoped("pi-tool-display@0.4.0")).length, 1, "a spec that misses the version does not apply");
assert.equal(check(overridden, scoped("other-package")).length, 1, "an override scoped elsewhere does not apply");
assert.deepEqual(check(overridden, { "@earendil-works/pi-tui": "1.7.0" }), [], "a top-level override applies everywhere");

// ---- the repository's lockfile ---------------------------------------------------------------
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

process.stdout.write("ok — lockfile-npm10: package-lock.json satisfies every peer edge npm 10 checks\n");
