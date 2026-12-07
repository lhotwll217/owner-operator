// Unit: package-lock.json passes the check `npm ci` runs on Node 22 / npm 10, so CI never fails
// after a local npm 11 install prunes a nested optional peer
// (mongoose/node_modules/gcp-metadata, seven times in this repo's history). The check is npm's
// own: npm 10's Arborist loads the lock, builds the ideal tree, and every package the ideal tree
// needs must already be in the lock at the same version. A sound lock resolves offline; a broken
// one makes Arborist fetch the missing manifest from the registry, as `npm ci` does.
import assert from "node:assert";
import { createRequire } from "node:module";
import { join } from "node:path";
import { repoRoot } from "../src/shared/repo-root";

interface TreeNode {
  name: string;
  version: string;
}
interface Tree {
  inventory: Map<string, TreeNode>;
}
const Arborist = createRequire(import.meta.url)("@npmcli/arborist") as new (options: { path: string }) => {
  loadVirtual(): Promise<Tree>;
  buildIdealTree(): Promise<Tree>;
};

/**
 * The errors `npm ci` reports for the lock in `path`: npm 10.9.11's ci command
 * (https://github.com/npm/cli/blob/3475294c2ef9d57a96e8778a1cf02afefe0130ae/lib/commands/ci.js#L49-L68)
 * and its lockfile comparison
 * (https://github.com/npm/cli/blob/3475294c2ef9d57a96e8778a1cf02afefe0130ae/lib/utils/validate-lockfile.js#L7-L27).
 */
async function npmCiLockfileErrors(path: string): Promise<string[]> {
  const arb = new Arborist({ path });
  const locked = new Map((await arb.loadVirtual()).inventory);
  const ideal = await arb.buildIdealTree();
  const errors: string[] = [];
  for (const [location, node] of ideal.inventory) {
    const lock = locked.get(location);
    if (!lock) errors.push(`Missing: ${node.name}@${node.version} from lock file`);
    else if (lock.version !== node.version) {
      errors.push(`Invalid: lock file's ${lock.name}@${lock.version} does not satisfy ${node.name}@${node.version}`);
    }
  }
  return errors;
}

// Fixtures are npm 10.9 lockfiles over local tarballs; each comment states what `npm ci` did.
const fixture = (name: string) => npmCiLockfileErrors(join(repoRoot, "test/fixtures/lockfile-npm10", name));

// The weed: npm 10's lock with the nested optional peer `host/node_modules/semver@6` removed,
// the shape npm 11 left behind for gcp-metadata. npm ci: `Missing: semver@6.3.2 from lock file`.
assert.deepEqual(await fixture("pruned-optional-peer"), ["Missing: semver@6.3.2 from lock file"]);

// A scoped override (`parent > semver`) still applies after npm hoists parent's dependency
// `child` to the root. npm ci: installs three packages.
assert.deepEqual(await fixture("hoisted-scoped-override"), []);

// An override changes a required peer's version but does not make it optional; the lock lacks
// the overridden semver. npm ci: `Missing: semver@7.8.5 from lock file`.
assert.deepEqual(await fixture("overridden-missing-peer"), ["Missing: semver@7.8.5 from lock file"]);

// ---- the repository's lockfile ---------------------------------------------------------------
const errors = await npmCiLockfileErrors(repoRoot);
assert.deepEqual(
  errors,
  [],
  `package-lock.json fails \`npm ci\` on Node 22 / npm 10:\n` +
    errors.map((line) => `  - ${line}`).join("\n") +
    `\nFix: regenerate the lockfile with npm 10 (npx npm@10 install --package-lock-only).`,
);

process.stdout.write("ok — lockfile-npm10: package-lock.json passes npm 10's `npm ci` lockfile check\n");
