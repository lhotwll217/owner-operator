// Unit: every hand-written .d.mts file declares the exact runtime value exports of its sibling
// .mjs module. The fixtures below pin the classification itself: a check that misreads
// `export default` or type-only aliases would pass stale declarations or reject valid ones.
import assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { declaredValueExports, exportDrift, findDeclarationFiles, type ExportDrift } from "./dts-parity";
import { repoRoot } from "./repo-root";

async function driftOf(pairs: Array<{ dtsPath: string; mjsPath: string }>): Promise<Map<string, ExportDrift>> {
  const declared = declaredValueExports(pairs.map((pair) => pair.dtsPath));
  const out = new Map<string, ExportDrift>();
  for (const { dtsPath, mjsPath } of pairs) {
    const mod = await import(pathToFileURL(mjsPath).href) as Record<string, unknown>;
    out.set(dtsPath, exportDrift(declared.get(dtsPath)!, Object.keys(mod)));
  }
  return out;
}

// ---- fixtures: the classification the production scan relies on ---------------------------
const fixtureRoot = mkdtempSync(join(tmpdir(), "oo-dts-parity-"));
try {
  // Re-export cases import from sibling modules, declared and implemented alongside.
  type Siblings = Record<string, { dts: string; mjs: string }>;
  const other: Siblings = {
    other: {
      dts: "export declare class Provider {}\nexport declare const value: number;\n",
      mjs: "export class Provider {}\nexport const value = 1;\n",
    },
  };
  // A type-only star stays a boundary when the name it carries is itself an alias, and when a
  // later named re-export crosses it.
  const starOverAlias: Siblings = {
    base: { dts: "declare class Provider {}\nexport { Provider };\n", mjs: "class Provider {}\nexport { Provider };\n" },
  };
  const namedOverStar: Siblings = {
    base: { dts: "export declare class Provider {}\n", mjs: "export class Provider {}\n" },
    middle: { dts: "export type * from \"./base.mjs\";\n", mjs: "export {};\n" },
  };
  // Legal export names that are not plain bindings: a reserved word, a Unicode identifier, and a
  // string name, each also carried over a type-only star and then a named re-export.
  const stringOverStar: Siblings = {
    base: {
      dts: "declare class Provider {}\nexport { Provider as \"foo-bar\", Provider as Příliš, Provider as delete };\n",
      mjs: "class Provider {}\nexport { Provider as \"foo-bar\", Provider as Příliš, Provider as delete };\n",
    },
    middle: { dts: "export type * from \"./base.mjs\";\n", mjs: "export {};\n" },
  };
  const cases: Array<{ name: string; dts: string; mjs: string; expected: ExportDrift; siblings?: Siblings }> = [
    {
      name: "matching default class",
      dts: "export default class Provider {}\n",
      mjs: "export default class Provider {}\n",
      expected: { missing: [], extra: [] },
    },
    {
      name: "stale default declaration",
      dts: "declare const old: number;\nexport default old;\n",
      mjs: "export {};\n",
      expected: { missing: [], extra: ["default"] },
    },
    {
      name: "interface exported through a specifier is not a value",
      dts: "interface Item { id: string }\nexport { Item };\n",
      mjs: "export const Item = {};\n",
      expected: { missing: ["Item"], extra: [] },
    },
    {
      name: "ordinary missing named export",
      dts: "export declare function present(): void;\n",
      mjs: "export function present() {}\nexport function added() {}\n",
      expected: { missing: ["added"], extra: [] },
    },
    {
      name: "values, enums, and type-only exports",
      dts: [
        "export declare const value: number;",
        "export declare enum Kind { A = \"a\" }",
        "export type Shape = { kind: Kind };",
        "export interface Row { id: string }",
        "declare function helper(): void;",
        "export { helper as renamed };",
        "",
      ].join("\n"),
      mjs: "export const value = 1;\nexport const Kind = { A: \"a\" };\nexport function renamed() {}\n",
      expected: { missing: [], extra: [] },
    },
    // A type-only export of a value-bearing symbol forbids value use, so the runtime must not
    // export it: an empty module is correct and a module exporting it has drifted.
    ...([
      ["declare class Provider {}\nexport type { Provider };\n"],
      ["declare class Provider {}\nexport { type Provider };\n"],
      ["export type { Provider } from \"./other.mjs\";\n", other],
      ["export { type Provider } from \"./other.mjs\";\n", other],
      ["import type { Provider } from \"./other.mjs\";\nexport { Provider };\n", other],
      ["import { type Provider } from \"./other.mjs\";\nexport { Provider };\n", other],
      ["export type * from \"./other.mjs\";\n", other],
      ["export type * from \"./base.mjs\";\n", starOverAlias],
      ["export { Provider } from \"./middle.mjs\";\n", namedOverStar],
    ] as Array<[string, Siblings?]>).flatMap(([dts, siblings]) => [
      { name: `type-only, empty runtime: ${dts}`, dts, mjs: "export {};\n", expected: { missing: [], extra: [] }, siblings },
      { name: `type-only, runtime exports it: ${dts}`, dts, mjs: "export class Provider {}\n", expected: { missing: ["Provider"], extra: [] }, siblings },
    ]),
    ...["delete", "Příliš", "\"foo-bar\""].flatMap((exported) => {
      const runtimeName = exported.replaceAll("\"", "");
      return [
        {
          name: `value export named ${exported}, matching runtime`,
          dts: `declare const value: number;\nexport { value as ${exported} };\n`,
          mjs: `const value = 1;\nexport { value as ${exported} };\n`,
          expected: { missing: [], extra: [] },
        },
        {
          name: `value export named ${exported}, stale runtime`,
          dts: `declare const value: number;\nexport { value as ${exported} };\n`,
          mjs: "export {};\n",
          expected: { missing: [], extra: [runtimeName] },
        },
        {
          name: `${exported} over a type-only star, empty runtime`,
          dts: `export { ${exported} } from "./middle.mjs";\n`,
          mjs: "export {};\n",
          expected: { missing: [], extra: [] },
          siblings: stringOverStar,
        },
        {
          name: `${exported} over a type-only star, runtime exports it`,
          dts: `export { ${exported} } from "./middle.mjs";\n`,
          mjs: `class Provider {}\nexport { Provider as ${exported} };\n`,
          expected: { missing: [runtimeName], extra: [] },
          siblings: stringOverStar,
        },
      ];
    }),
    // A line terminator inside a string name must not shift which later export is type-only.
    ...[
      { runtime: "", expected: { missing: [], extra: [] } },
      { runtime: "export { Provider };\n", expected: { missing: ["Provider"], extra: [] } },
    ].map(({ runtime, expected }) => ({
      name: `string name with U+2028 before a type-only export (runtime exports ${runtime ? "Provider" : "only values"})`,
      dts: "declare const a: number;\ndeclare class Provider {}\nexport { a as \"x y\" };\nexport type { Provider };\n",
      mjs: `const a = 1;\nclass Provider {}\nexport { a as "x y" };\n${runtime}`,
      expected,
    })),
    {
      name: "value re-exports stay values",
      dts: "export { Provider } from \"./other.mjs\";\nexport * from \"./other.mjs\";\n",
      mjs: "export { Provider, value } from \"./other.mjs\";\n",
      expected: { missing: [], extra: [] },
      siblings: other,
    },
  ];
  const pairs = cases.map((testCase, index) => {
    const dir = join(fixtureRoot, `case-${index}`);
    mkdirSync(dir, { recursive: true });
    const dtsPath = join(dir, "module.d.mts");
    const mjsPath = join(dir, "module.mjs");
    writeFileSync(dtsPath, testCase.dts);
    writeFileSync(mjsPath, testCase.mjs);
    for (const [name, sibling] of Object.entries(testCase.siblings ?? {})) {
      writeFileSync(join(dir, `${name}.d.mts`), sibling.dts);
      writeFileSync(join(dir, `${name}.mjs`), sibling.mjs);
    }
    return { dtsPath, mjsPath };
  });
  // Discovery walks nested directories and skips dependency trees.
  mkdirSync(join(fixtureRoot, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(fixtureRoot, "node_modules", "dep", "index.d.mts"), "export {};\n");
  assert.deepEqual(
    findDeclarationFiles(fixtureRoot),
    cases.flatMap((testCase, index) => [
      pairs[index].dtsPath,
      ...Object.keys(testCase.siblings ?? {}).map((name) => join(fixtureRoot, `case-${index}`, `${name}.d.mts`)),
    ]).sort(),
  );

  const drift = await driftOf(pairs);
  for (const [index, testCase] of cases.entries()) {
    assert.deepEqual(drift.get(pairs[index].dtsPath), testCase.expected, testCase.name);
  }
} finally {
  rmSync(fixtureRoot, { recursive: true, force: true });
}

// ---- production: every declaration in the tree matches its runtime module ------------------
const declarationFiles = ["src", "packages", "eval"]
  .map((dir) => join(repoRoot, dir))
  .filter((dir) => existsSync(dir))
  .flatMap(findDeclarationFiles)
  .sort();

const failures: string[] = [];
const paired = declarationFiles.flatMap((dtsPath) => {
  const mjsPath = dtsPath.replace(/\.d\.mts$/, ".mjs");
  if (existsSync(mjsPath)) return [{ dtsPath, mjsPath }];
  failures.push(`${relative(repoRoot, dtsPath)}: sibling ${relative(repoRoot, mjsPath)} does not exist`);
  return [];
});
for (const [dtsPath, { missing, extra }] of await driftOf(paired)) {
  if (missing.length === 0 && extra.length === 0) continue;
  const parts = [
    ...(missing.length > 0 ? [`missing in .d.mts: ${missing.join(", ")}`] : []),
    ...(extra.length > 0 ? [`declared in .d.mts but absent from .mjs: ${extra.join(", ")}`] : []),
  ];
  failures.push(`${relative(repoRoot, dtsPath)}: ${parts.join("; ")}`);
}

assert.deepEqual(
  failures,
  [],
  `hand-written .d.mts exports drifted from their sibling .mjs modules:\n${failures.join("\n")}`,
);

process.stdout.write(`ok — dts-parity: ${declarationFiles.length} .d.mts files match their sibling .mjs exports\n`);
