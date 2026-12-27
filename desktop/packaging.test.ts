import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';
import { describe, expect, it } from 'vitest';

/**
 * The owner's shell is packaged with no dependencies at all (desktop/package.mjs stages app-dist only, and
 * electron-builder.json excludes node_modules), so anything main.js loads at startup must be Electron, Node or the
 * shell's own files. On 2026-10-30 a static import of electron-updater (needed only by Share builds) stopped a rebuilt
 * shell from starting on the owner’s PC; every test passed, because node_modules is there in the repo. A package only a Share
 * build needs is imported inside the function that uses it, as desktop/updates.ts does.
 */
const root = path.resolve(__dirname, '..');
const allowed = (name: string) => name === 'electron' || name.startsWith('node:') || builtinModules.includes(name);

function staticImports(source: string): string[] {
  const found: string[] = [];
  for (const m of source.matchAll(/^\s*(import|export)\s+(?:([^'";]*?)\s+from\s+)?['"]([^'"]+)['"]/gm)) {
    if (!/^type\b/.test(m[2] ?? '')) found.push(m[3]!);
  }
  return found;
}

/** Everything main.ts reaches through static imports, following the shell's relative imports. */
function reachable(entry: string): { files: string[]; packages: Array<{ name: string; from: string }> } {
  const files = new Set<string>(), packages: Array<{ name: string; from: string }> = [];
  const visit = (file: string) => {
    if (files.has(file)) return;
    files.add(file);
    for (const name of staticImports(fs.readFileSync(file, 'utf8'))) {
      if (!name.startsWith('.')) { packages.push({ name, from: path.relative(root, file) }); continue; }
      const target = path.resolve(path.dirname(file), name).replace(/\.js$/, '.ts');
      if (fs.existsSync(target)) visit(target);
    }
  };
  visit(entry);
  return { files: [...files], packages };
}

describe('the packaged shell', () => {
  it('reads static imports, and skips type-only ones', () => {
    expect(staticImports("import a from 'a';\nimport { b } from \"b\";\nimport type { C } from 'c';\nimport 'd';\nexport { e } from 'e';\nconst f = await import('f');")).toEqual(['a', 'b', 'd', 'e']);
  });

  it('loads nothing at startup that is not packaged with it', () => {
    const { files, packages } = reachable(path.join(root, 'desktop', 'main.ts'));
    expect(files.length).toBeGreaterThan(3);
    expect(packages.filter((p) => !allowed(p.name))).toEqual([]);
  });
});
