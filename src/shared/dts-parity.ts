// Parity between a hand-written .d.mts declaration and the runtime exports of its sibling .mjs.
// The declaration side is resolved by the TypeScript checker, so `export default`, re-exported
// aliases, and type-only names are classified the way TypeScript itself sees them.
import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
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

// TS1485: "'X' resolves to a type-only declaration and must be imported using a type-only import
// when 'verbatimModuleSyntax' is enabled". The checker raises it for every type-only hop it
// crosses, including `export type *` boundaries, which the public symbol API does not expose.
const typeOnlyImport = 1485;

/** The value names a module declares, as the checker resolves them (aliases followed). */
export function declaredValueExports(dtsPaths: readonly string[]): Map<string, Set<string>> {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    noLib: true,
    types: [],
    skipLibCheck: true,
  };
  const program = ts.createProgram([...dtsPaths], options);
  const checker = program.getTypeChecker();

  // A name is a runtime value only if its target carries a value meaning. An unresolvable alias
  // resolves to the checker's unknown symbol, which carries a value flag, so it is reported
  // against the runtime module rather than silently dropped.
  const candidates = new Map<string, string[]>();
  for (const dtsPath of dtsPaths) {
    const source = program.getSourceFile(dtsPath);
    if (!source) throw new Error(`TypeScript did not load ${dtsPath}`);
    const moduleSymbol = checker.getSymbolAtLocation(source);
    const exports = moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : [];
    candidates.set(dtsPath, exports.flatMap((exported) => {
      const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      return target.flags & ts.SymbolFlags.Value ? [exported.name] : [];
    }));
  }

  // A value-bearing name exported through any type-only hop is still forbidden as a value, so
  // the runtime module must not export it. Ask the checker directly: a probe module imports each
  // candidate under verbatimModuleSyntax, and the type-only diagnostic names the ones TypeScript
  // rejects. Every legal export name imports by its string form under a generated local. The
  // probe never uses a local as a value: TypeScript 5.9 crashes checking a value use of a renamed
  // import whose name crossed `export type *` and then a named re-export.
  const probeOptions: ts.CompilerOptions = { ...options, verbatimModuleSyntax: true };
  const probes = new Map<string, { dtsPath: string; text: string; names: string[] }>();
  for (const [index, dtsPath] of dtsPaths.entries()) {
    const names = candidates.get(dtsPath)!;
    const specifier = JSON.stringify(`./${basename(dtsPath).replace(/\.d\.mts$/, ".mjs")}`);
    const text = names.map((name, i) => `import { ${JSON.stringify(name)} as __dts_parity_${i} } from ${specifier};\n`).join("");
    probes.set(join(dirname(dtsPath), `__dts_parity_probe_${index}__.mts`), { dtsPath, text, names });
  }
  const host = ts.createCompilerHost(probeOptions);
  const { getSourceFile, fileExists, readFile } = host;
  host.getSourceFile = (fileName, languageVersion, ...rest) => {
    const probe = probes.get(fileName);
    return probe ? ts.createSourceFile(fileName, probe.text, languageVersion) : getSourceFile.call(host, fileName, languageVersion, ...rest);
  };
  host.fileExists = (fileName) => probes.has(fileName) || fileExists.call(host, fileName);
  host.readFile = (fileName) => probes.get(fileName)?.text ?? readFile.call(host, fileName);
  const probeProgram = ts.createProgram({ rootNames: [...probes.keys()], options: probeOptions, host });

  const result = new Map<string, Set<string>>();
  for (const [probePath, { dtsPath, names }] of probes) {
    const probeSource = probeProgram.getSourceFile(probePath)!;
    if (probeProgram.getSyntacticDiagnostics(probeSource).length > 0) {
      throw new Error(`cannot probe the exports of ${dtsPath} as values: ${names.join(", ")}`);
    }
    // Probe statement i imports names[i]. Match by statement, not line: a string name may hold
    // a line terminator (U+2028), which shifts every later line.
    const statementAt = (position: number) =>
      probeSource.statements.findIndex((statement) => statement.pos <= position && position < statement.end);
    const typeOnly = new Set(probeProgram.getSemanticDiagnostics(probeSource)
      .filter((diagnostic) => diagnostic.code === typeOnlyImport && diagnostic.start !== undefined)
      .map((diagnostic) => statementAt(diagnostic.start!)));
    result.set(dtsPath, new Set(names.filter((_, index) => !typeOnly.has(index))));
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
