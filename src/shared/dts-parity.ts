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
  const memo = new Map<ts.Symbol, Set<string>>();

  // A name is a runtime value only if its target carries a value meaning AND no hop on the way
  // there was written type-only (`export type { X }`, `export { type X }`, `import type`):
  // TypeScript forbids value use of such a name, so the runtime module must not export it.
  const isValueAlias = (exported: ts.Symbol): boolean => {
    for (let hop: ts.Symbol | undefined = exported; hop && hop.flags & ts.SymbolFlags.Alias; hop = checker.getImmediateAliasedSymbol(hop)) {
      if (hop.declarations?.some(ts.isPartOfTypeOnlyImportOrExportDeclaration)) return false;
    }
    // An unresolvable alias resolves to the checker's unknown symbol, which carries a value
    // flag, so it is reported against the runtime module rather than silently dropped.
    return (checker.getAliasedSymbol(exported).flags & ts.SymbolFlags.Value) !== 0;
  };

  const valueExportsOf = (moduleSymbol: ts.Symbol): Set<string> => {
    const known = memo.get(moduleSymbol);
    if (known) return known;
    const names = new Set<string>();
    memo.set(moduleSymbol, names);
    const sources = new Set(moduleSymbol.declarations?.map((declaration) => declaration.getSourceFile()));
    // `export * from` and `export type * from` carry no alias symbol: their names arrive as the
    // target module's own symbols, so the star declaration itself decides whether they are values.
    const valueStars = [...sources].flatMap((source) => source.statements).flatMap((statement) => {
      if (!ts.isExportDeclaration(statement) || statement.exportClause || statement.isTypeOnly || !statement.moduleSpecifier) return [];
      const target = checker.getSymbolAtLocation(statement.moduleSpecifier);
      return target ? [target] : [];
    });
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const local = exported.declarations?.some((declaration) => sources.has(declaration.getSourceFile())) ?? false;
      const isValue = exported.flags & ts.SymbolFlags.Alias
        ? isValueAlias(exported)
        : local
          ? (exported.flags & ts.SymbolFlags.Value) !== 0
          : valueStars.some((target) => valueExportsOf(target).has(exported.name));
      if (isValue) names.add(exported.name);
    }
    return names;
  };

  const result = new Map<string, Set<string>>();
  for (const dtsPath of dtsPaths) {
    const source = program.getSourceFile(dtsPath);
    if (!source) throw new Error(`TypeScript did not load ${dtsPath}`);
    const moduleSymbol = checker.getSymbolAtLocation(source);
    result.set(dtsPath, moduleSymbol ? valueExportsOf(moduleSymbol) : new Set());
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
