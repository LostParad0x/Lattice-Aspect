import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkHostImports } from '../../scripts/check-host-imports.mjs';

const tempDirs: string[] = [];

function makeTempTree(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-host-imports-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('WP-10 host import-boundary lint (transitive electron check)', () => {
  it('passes on the real repository tree with zero direct or transitive electron imports in host code', () => {
    const result = checkHostImports();
    expect(result.checkedFiles).toBeGreaterThan(50);
    expect(result.violations).toEqual([]);
  });

  it('allows electron imports confined to desktop/ while clean host code passes', () => {
    const root = makeTempTree({
      'desktop/main.ts': "import { app } from 'electron';\nexport const name = app.getName();\n",
      'server/runtime-host/index.ts': "import { helper } from '../lib/helper.js';\nexport const run = () => helper();\n",
      'server/lib/helper.ts': "export const helper = () => 'ok';\n",
      'shared/types.ts': 'export type Ok = true;\n',
    });

    const result = checkHostImports(root);
    expect(result.checkedFiles).toBe(3);
    expect(result.violations).toEqual([]);
  });

  it('rejects a direct electron import in host code', () => {
    const root = makeTempTree({
      'server/runtime-host/bad.ts': "import { BrowserWindow } from 'electron';\nexport const w = BrowserWindow;\n",
    });

    const result = checkHostImports(root);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toEqual({
      entrypoint: 'server/runtime-host/bad.ts',
      specifier: 'electron',
      chain: ['server/runtime-host/bad.ts', 'electron'],
    });
  });

  it('follows multi-hop transitive imports (including re-exports, dynamic import, require, and desktop/ cross-imports) and reports the full chain', () => {
    const root = makeTempTree({
      'server/runtime-host/entry.ts': "import { bridge } from '../lib/bridge.js';\nexport const boot = () => bridge();\n",
      'server/lib/bridge.ts': "export { deepFn as bridge } from './deep/index.js';\n",
      'server/lib/deep/index.ts': "import { shellRef } from '../../../desktop/shell-helper.js';\nexport const deepFn = () => shellRef;\n",
      'desktop/shell-helper.ts': "const el = await import('electron');\nexport const shellRef = el;\n",
      'shared/updater-leak.ts': "import { autoUpdater } from 'electron-updater';\nexport const u = autoUpdater;\n",
      'server/process/req-leak.ts': "const e = require('electron/main');\nexport const x = e;\n",
    });

    const result = checkHostImports(root);
    const byEntry = new Map(result.violations.map((v) => [v.entrypoint, v]));

    expect(byEntry.get('server/runtime-host/entry.ts')).toEqual({
      entrypoint: 'server/runtime-host/entry.ts',
      specifier: 'electron',
      chain: [
        'server/runtime-host/entry.ts',
        'server/lib/bridge.ts',
        'server/lib/deep/index.ts',
        'desktop/shell-helper.ts',
        'electron',
      ],
    });
    expect(byEntry.get('shared/updater-leak.ts')?.specifier).toBe('electron-updater');
    expect(byEntry.get('server/process/req-leak.ts')?.specifier).toBe('electron/main');
  });

  it('handles circular imports cleanly without infinite loops and still detects transitive electron branches', () => {
    const cleanRoot = makeTempTree({
      'server/a.ts': "import { b } from './b.js';\nexport const a = () => b;\n",
      'server/b.ts': "import { a } from './a.js';\nexport const b = () => a;\n",
    });
    expect(checkHostImports(cleanRoot).violations).toEqual([]);

    const dirtyRoot = makeTempTree({
      'server/a.ts': "import { b } from './b.js';\nexport const a = () => b;\n",
      'server/b.ts': "import { a } from './a.js';\nimport { c } from './c.js';\nexport const b = () => [a, c];\n",
      'server/c.ts': "import type { App } from 'electron';\nexport type c = App;\n",
    });
    const dirtyRes = checkHostImports(dirtyRoot);
    const aViolation = dirtyRes.violations.find((v) => v.entrypoint === 'server/a.ts');
    expect(aViolation).toEqual({
      entrypoint: 'server/a.ts',
      specifier: 'electron',
      chain: ['server/a.ts', 'server/b.ts', 'server/c.ts', 'electron'],
    });
  });

  it('follows tsconfig paths aliases, baseUrl imports, and package.json #imports transitively', () => {
    const root = makeTempTree({
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '@desktop/*': ['desktop/*'],
            '@shared/*': ['shared/*'],
          },
        },
      }),
      'tsconfig.server.json': JSON.stringify({
        extends: './tsconfig.base.json',
      }),
      'package.json': JSON.stringify({
        name: 'fixture-app',
        imports: {
          '#bridge': { node: './desktop/bridge.ts', default: './desktop/bridge.ts' },
          '#sub/*': './desktop/sub/*.ts',
        },
      }),
      'desktop/shell.ts': "import { app } from 'electron';\nexport const shell = app;\n",
      'desktop/base-helper.ts': "import { ipcMain } from 'electron';\nexport const h = ipcMain;\n",
      'desktop/bridge.ts': "import { shell } from 'electron';\nexport const b = shell;\n",
      'desktop/sub/deep.ts': "import { dialog } from 'electron';\nexport const d = dialog;\n",
      'shared/clean.ts': 'export const ok = 1;\n',
      'server/alias-leak.ts': "import { shell } from '@desktop/shell.js';\nexport const x = shell;\n",
      'server/baseurl-leak.ts': "import { h } from 'desktop/base-helper.js';\nexport const y = h;\n",
      'server/subpath-leak.ts': "import { b } from '#bridge';\nexport const z = b;\n",
      'server/subpath-wild-leak.ts': "import { d } from '#sub/deep';\nexport const w = d;\n",
      'server/clean-alias.ts': "import { ok } from '@shared/clean.js';\nexport const c = ok;\n",
    });

    const result = checkHostImports(root);
    const byEntry = new Map(result.violations.map((v) => [v.entrypoint, v]));

    expect(byEntry.get('server/clean-alias.ts')).toBeUndefined();
    expect(byEntry.get('server/alias-leak.ts')).toEqual({
      entrypoint: 'server/alias-leak.ts',
      specifier: 'electron',
      chain: ['server/alias-leak.ts', 'desktop/shell.ts', 'electron'],
    });
    expect(byEntry.get('server/baseurl-leak.ts')).toEqual({
      entrypoint: 'server/baseurl-leak.ts',
      specifier: 'electron',
      chain: ['server/baseurl-leak.ts', 'desktop/base-helper.ts', 'electron'],
    });
    expect(byEntry.get('server/subpath-leak.ts')).toEqual({
      entrypoint: 'server/subpath-leak.ts',
      specifier: 'electron',
      chain: ['server/subpath-leak.ts', 'desktop/bridge.ts', 'electron'],
    });
    expect(byEntry.get('server/subpath-wild-leak.ts')).toEqual({
      entrypoint: 'server/subpath-wild-leak.ts',
      specifier: 'electron',
      chain: ['server/subpath-wild-leak.ts', 'desktop/sub/deep.ts', 'electron'],
    });
  });

  it('catches createRequire() direct, chained, namespace, relative, alias, and package calls', () => {
    const root = makeTempTree({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { '@desk/*': ['desktop/*'] },
        },
      }),
      'desktop/target.ts': "import { app } from 'electron';\nexport const t = app;\n",
      'server/lib/proxy.ts': "const e = require('electron');\nexport const p = e;\n",
      'node_modules/pkg-via-req/package.json': JSON.stringify({
        name: 'pkg-via-req',
        version: '1.0.0',
        dependencies: { electron: '^35.0.0' },
      }),
      'server/var-req.ts': "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nexport const e = req('electron');\n",
      'server/chained-req.ts': "import { createRequire } from 'module';\nexport const e = createRequire(import.meta.url)('electron/main');\n",
      'server/ns-rel-req.ts': "import * as mod from 'node:module';\nconst r = mod.createRequire(import.meta.url);\nexport const p = r('./lib/proxy.js');\n",
      'server/alias-req.ts': "import { createRequire as makeReq } from 'node:module';\nconst r = makeReq(import.meta.url);\nexport const t = r('@desk/target.js');\n",
      'server/pkg-req.ts': "import { createRequire } from 'node:module';\nconst r = createRequire(import.meta.url);\nexport const k = r('pkg-via-req');\n",
    });

    const result = checkHostImports(root);
    const byEntry = new Map(result.violations.map((v) => [v.entrypoint, v]));

    expect(byEntry.get('server/var-req.ts')?.chain).toEqual(['server/var-req.ts', 'electron']);
    expect(byEntry.get('server/chained-req.ts')?.chain).toEqual(['server/chained-req.ts', 'electron/main']);
    expect(byEntry.get('server/ns-rel-req.ts')?.chain).toEqual(['server/ns-rel-req.ts', 'server/lib/proxy.ts', 'electron']);
    expect(byEntry.get('server/alias-req.ts')?.chain).toEqual(['server/alias-req.ts', 'desktop/target.ts', 'electron']);
    expect(byEntry.get('server/pkg-req.ts')?.chain).toEqual(['server/pkg-req.ts', 'pkg-via-req', 'electron']);
  });

  it('follows imported npm packages transitively through node_modules dependencies, optionalDependencies, and non-optional peerDependencies while allowing optional peerDependencies', () => {
    const updaterPkg = ['electron', 'updater'].join('-');
    const root = makeTempTree({
      'node_modules/pkg-top/package.json': JSON.stringify({
        name: 'pkg-top',
        version: '1.0.0',
        dependencies: { '@scope/mid': '^1.0.0' },
      }),
      'node_modules/@scope/mid/package.json': JSON.stringify({
        name: '@scope/mid',
        version: '1.0.0',
        optionalDependencies: { 'pkg-leaf': '^1.0.0' },
      }),
      'node_modules/pkg-leaf/package.json': JSON.stringify({
        name: 'pkg-leaf',
        version: '1.0.0',
        peerDependencies: { [updaterPkg]: '^6.0.0' },
      }),
      'node_modules/pkg-opt-peer/package.json': JSON.stringify({
        name: 'pkg-opt-peer',
        version: '1.0.0',
        peerDependencies: { electron: '>=20' },
        peerDependenciesMeta: { electron: { optional: true } },
      }),
      'node_modules/pkg-cycle-a/package.json': JSON.stringify({
        name: 'pkg-cycle-a',
        version: '1.0.0',
        dependencies: { 'pkg-cycle-b': '^1.0.0' },
      }),
      'node_modules/pkg-cycle-b/package.json': JSON.stringify({
        name: 'pkg-cycle-b',
        version: '1.0.0',
        dependencies: { 'pkg-cycle-a': '^1.0.0' },
      }),
      'server/deep-pkg-leak.ts': "import { x } from 'pkg-top/sub/path';\nexport const out = x;\n",
      'server/opt-peer-ok.ts': "import { y } from 'pkg-opt-peer';\nexport const ok = y;\n",
      'server/cycle-pkg-ok.ts': "import { z } from 'pkg-cycle-a';\nexport const c = z;\n",
    });

    const result = checkHostImports(root);
    const byEntry = new Map(result.violations.map((v) => [v.entrypoint, v]));

    expect(byEntry.get('server/opt-peer-ok.ts')).toBeUndefined();
    expect(byEntry.get('server/cycle-pkg-ok.ts')).toBeUndefined();
    expect(byEntry.get('server/deep-pkg-leak.ts')).toEqual({
      entrypoint: 'server/deep-pkg-leak.ts',
      specifier: updaterPkg,
      chain: ['server/deep-pkg-leak.ts', 'pkg-top', '@scope/mid', 'pkg-leaf', updaterPkg],
    });
  });
});
