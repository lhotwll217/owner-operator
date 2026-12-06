// Unit: every hand-written .d.mts file declares the exact runtime value exports of its sibling
// .mjs module. Catches missing or stale declarations without executing model calls or temp files.
import assert from "node:assert";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { repoRoot } from "./repo-root";

function findDeclarationFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "vendor") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".d.mts")) out.push(full);
    }
  };
  walk(root);
  return out;
}

function declaredValueExports(filePath: string): Set<string> {
  const source = ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true);
  const exports = new Set<string>();
  const hasExportModifier = (node: ts.Node) =>
    ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));

  for (const stmt of source.statements) {
    if (ts.isFunctionDeclaration(stmt) && hasExportModifier(stmt) && stmt.name) {
      exports.add(stmt.name.text);
    } else if (ts.isClassDeclaration(stmt) && hasExportModifier(stmt) && stmt.name) {
      exports.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) exports.add(decl.name.text);
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) {
        if (!spec.isTypeOnly) exports.add(spec.name.text);
      }
    }
  }
  return exports;
}

const declarationFiles = ["src", "packages", "eval"]
  .map((dir) => join(repoRoot, dir))
  .filter((dir) => existsSync(dir))
  .flatMap(findDeclarationFiles)
  .sort();

assert.ok(declarationFiles.length >= 10, `expected .d.mts files (found ${declarationFiles.length})`);

const failures: string[] = [];
for (const dtsPath of declarationFiles) {
  const mjsPath = dtsPath.replace(/\.d\.mts$/, ".mjs");
  const label = relative(repoRoot, dtsPath);
  if (!existsSync(mjsPath)) {
    failures.push(`${label}: sibling ${relative(repoRoot, mjsPath)} does not exist`);
    continue;
  }
  const mod = await import(pathToFileURL(mjsPath).href) as Record<string, unknown>;
  const runtimeExports = Object.keys(mod).sort();
  const declared = declaredValueExports(dtsPath);
  const missing = runtimeExports.filter((name) => !declared.has(name));
  const extra = [...declared].filter((name) => !runtimeExports.includes(name)).sort();
  if (missing.length > 0 || extra.length > 0) {
    const parts = [
      ...(missing.length > 0 ? [`missing in .d.mts: ${missing.join(", ")}`] : []),
      ...(extra.length > 0 ? [`declared in .d.mts but absent from .mjs: ${extra.join(", ")}`] : []),
    ];
    failures.push(`${label}: ${parts.join("; ")}`);
  }
}

assert.deepEqual(
  failures,
  [],
  `hand-written .d.mts exports drifted from their sibling .mjs modules:\n${failures.join("\n")}`,
);

process.stdout.write(`ok — dts-parity: ${declarationFiles.length} .d.mts files match their sibling .mjs exports\n`);
