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

// TS1361/TS1362: "'X' cannot be used as a value because it was imported using 'import type' /
// exported using 'export type'". The checker raises them for every type-only hop it crosses,
// including `export type *` boundaries, which the public symbol API does not expose.
const typeOnlyValueUse = new Set([1361, 1362]);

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
  // the runtime module must not export it. Ask the checker directly: a probe module uses each
  // candidate as a value, and the type-only diagnostics name the ones TypeScript rejects.
  // Identifier names are imported unrenamed: TypeScript 5.9 crashes checking a renamed import of
  // a name that crossed `export type *` and then a named re-export. `default` and string names
  // never travel through `export *`, so renaming them cannot reach that path.
  const probes = new Map<string, { dtsPath: string; text: string; names: string[] }>();
  for (const [index, dtsPath] of dtsPaths.entries()) {
    const names = candidates.get(dtsPath)!;
    const specifier = JSON.stringify(`./${basename(dtsPath).replace(/\.d\.mts$/, ".mjs")}`);
    const text = names.map((name, i) => {
      const local = /^[A-Za-z_$][\w$]*$/.test(name) && name !== "default" ? name : `__dts_parity_${i}`;
      const imported = local === name ? name : `${JSON.stringify(name)} as ${local}`;
      return `import { ${imported} } from ${specifier}; ${local};\n`;
    }).join("");
    probes.set(join(dirname(dtsPath), `__dts_parity_probe_${index}__.mts`), { dtsPath, text, names });
  }
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile } = host;
  host.getSourceFile = (fileName, languageVersion, ...rest) => {
    const probe = probes.get(fileName);
    return probe ? ts.createSourceFile(fileName, probe.text, languageVersion) : getSourceFile.call(host, fileName, languageVersion, ...rest);
  };
  host.fileExists = (fileName) => probes.has(fileName) || fileExists.call(host, fileName);
  host.readFile = (fileName) => probes.get(fileName)?.text ?? readFile.call(host, fileName);
  const probeProgram = ts.createProgram({ rootNames: [...probes.keys()], options, host });

  const result = new Map<string, Set<string>>();
  for (const [probePath, { dtsPath, names }] of probes) {
    const probeSource = probeProgram.getSourceFile(probePath)!;
    if (probeProgram.getSyntacticDiagnostics(probeSource).length > 0) {
      throw new Error(`cannot probe the exports of ${dtsPath} as values: ${names.join(", ")}`);
    }
    const typeOnly = new Set(probeProgram.getSemanticDiagnostics(probeSource)
      .filter((diagnostic) => typeOnlyValueUse.has(diagnostic.code) && diagnostic.start !== undefined)
      .map((diagnostic) => probeSource.getLineAndCharacterOfPosition(diagnostic.start!).line));
    result.set(dtsPath, new Set(names.filter((_, line) => !typeOnly.has(line))));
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
