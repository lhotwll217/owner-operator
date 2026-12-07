// Parity between a hand-written .d.mts declaration and the runtime exports of its sibling .mjs.
// The declaration side is resolved by the TypeScript checker, so `export default`, re-exported
// aliases, and type-only names are classified the way TypeScript itself sees them.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

export function findDeclarationFiles(root: string): string[] {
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
  return out.sort();
}

/** The value names a module declares, as the checker resolves them (aliases followed). */
export function declaredValueExports(dtsPaths: readonly string[]): Map<string, Set<string>> {
  const program = ts.createProgram([...dtsPaths], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    noLib: true,
    types: [],
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const result = new Map<string, Set<string>>();
  for (const dtsPath of dtsPaths) {
    const source = program.getSourceFile(dtsPath);
    if (!source) throw new Error(`TypeScript did not load ${dtsPath}`);
    const moduleSymbol = checker.getSymbolAtLocation(source);
    const names = new Set<string>();
    for (const exported of moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : []) {
      const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      // An unresolvable alias resolves to the checker's unknown symbol, which carries a value
      // flag, so it is reported against the runtime module rather than silently dropped.
      if (target.flags & ts.SymbolFlags.Value) names.add(exported.name);
    }
    result.set(dtsPath, names);
  }
  return result;
}

export interface ExportDrift {
  missing: string[];
  extra: string[];
}

export function exportDrift(declared: ReadonlySet<string>, runtime: readonly string[]): ExportDrift {
  return {
    missing: runtime.filter((name) => !declared.has(name)).sort(),
    extra: [...declared].filter((name) => !runtime.includes(name)).sort(),
  };
}
