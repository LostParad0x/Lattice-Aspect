import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error plain JavaScript script, not part of the server build
import { checkCargoLicences, checkLicences, evaluate, licenceOf, noticesGaps } from '../../scripts/licences.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pkg = (version: string, license?: unknown, extra: Record<string, unknown> = {}) => ({ version, ...(license === undefined ? {} : { license }), ...extra });
const lock = (packages: Record<string, unknown>) => ({ name: 'fixture', lockfileVersion: 3, packages: { '': { name: 'fixture', version: '1.0.0' }, ...packages } });
const clean = () => lock({
  'node_modules/a': pkg('1.0.0', 'MIT'),
  'node_modules/b': pkg('2.0.0', 'Apache-2.0', { dev: true }),
  'node_modules/a/node_modules/c': pkg('0.1.0', '(MIT OR CC0-1.0)'),
  'node_modules/d': pkg('3.0.0', 'GPL-3.0-or-later OR ISC'),
  'node_modules/e': pkg('1.0.0', undefined, { licenses: [{ type: 'BSD-3-Clause' }] }),
  'node_modules/@anthropic-ai/claude-agent-sdk': pkg('0.3.285', 'SEE LICENSE IN README.md'),
  'node_modules/@anthropic-ai/claude-agent-sdk-win32-x64': pkg('0.3.285', 'SEE LICENSE IN LICENSE.md', { optional: true }),
  'packages/local': pkg('1.0.0', undefined, { link: true }),
});

/** The licence allow-list (Herdr review H0, 2026-11-06): scripts/licences.mjs, run by npm run check after lint. */
describe('licence allow-list', () => {
  it('passes a clean lock, honouring OR, nested packages, the old licenses array and the pinned exceptions', () => {
    const r = checkLicences(clean());
    expect(r.failures).toEqual([]);
    expect(r.notes).toEqual([]);
    expect(r.seen.map((p: { name: string }) => p.name)).toEqual(['a', 'b', 'c', 'd', 'e', '@anthropic-ai/claude-agent-sdk', '@anthropic-ai/claude-agent-sdk-win32-x64']);
  });

  it('fails an injected GPL entry, one line naming the package', () => {
    const l = clean();
    (l.packages as Record<string, unknown>)['node_modules/evil'] = pkg('6.6.6', 'GPL-3.0-only', { dev: true });
    expect(checkLicences(l).failures).toEqual(['evil@6.6.6 (dev): GPL-3.0-only is copyleft (GPL-3.0)']);
  });

  it('fails LGPL, AGPL, SSPL, EUPL, CC-BY-SA, an AND with copyleft, UNLICENSED, missing, unknown and an unpinned SEE LICENSE', () => {
    const r = checkLicences(lock({
      'node_modules/l': pkg('1.0.0', 'LGPL-2.1'), 'node_modules/ag': pkg('1.0.0', 'AGPL-3.0'), 'node_modules/s': pkg('1.0.0', 'SSPL-1.0'),
      'node_modules/eu': pkg('1.0.0', 'EUPL-1.2'), 'node_modules/sa': pkg('1.0.0', 'CC-BY-SA-4.0'), 'node_modules/both': pkg('1.0.0', '(MIT AND GPL-2.0+)'),
      'node_modules/u': pkg('1.0.0', 'UNLICENSED'), 'node_modules/m': pkg('1.0.0'), 'node_modules/x': pkg('1.0.0', 'Frobnitz-1.0'),
      'node_modules/see': pkg('1.0.0', 'SEE LICENSE IN LICENSE'), 'node_modules/@anthropic-ai/claude-agent-sdk': pkg('0.4.0', 'MIT AND Proprietary'),
    }));
    expect(r.failures).toEqual([
      'l@1.0.0: LGPL-2.1 is copyleft (LGPL-2.1)', 'ag@1.0.0: AGPL-3.0 is copyleft (AGPL-3.0)', 's@1.0.0: SSPL-1.0 is copyleft (SSPL-1.0)',
      'eu@1.0.0: EUPL-1.2 is copyleft (EUPL-1.2)', 'sa@1.0.0: CC-BY-SA-4.0 is copyleft (CC-BY-SA-4.0)', 'both@1.0.0: (MIT AND GPL-2.0+) is copyleft (GPL-2.0)',
      'u@1.0.0: UNLICENSED (proprietary, no grant)', 'm@1.0.0: no licence declared', 'x@1.0.0: Frobnitz-1.0 is not on the allow-list',
      'see@1.0.0: SEE LICENSE IN LICENSE is not on the allow-list', '@anthropic-ai/claude-agent-sdk@0.4.0: MIT AND Proprietary is not on the allow-list',
    ]);
  });

  it('reports MPL-2.0 as file-level copyleft without failing', () => {
    const r = checkLicences(lock({ 'node_modules/m': pkg('1.0.0', 'MPL-2.0') }));
    expect(r.failures).toEqual([]);
    expect(r.notes).toEqual(['m@1.0.0: MPL-2.0, file-level copyleft: a copied or changed MPL file stays MPL']);
  });

  it('prefers the installed package.json when it is the same version, and the lock otherwise', () => {
    const l = lock({ 'node_modules/a': pkg('1.0.0', 'MIT'), 'node_modules/b': pkg('1.0.0', 'MIT') });
    const installed: Record<string, unknown> = { 'node_modules/a': { version: '1.0.0', license: 'GPL-2.0' }, 'node_modules/b': { version: '0.9.0', license: 'GPL-2.0' } };
    expect(checkLicences(l, (k: string) => installed[k]).failures).toEqual(['a@1.0.0: GPL-2.0 is copyleft (GPL-2.0)']);
  });

  it('reads the licence forms npm has used, and SPDX expressions', () => {
    expect(licenceOf({ license: { type: 'ISC' } })).toBe('ISC');
    expect(licenceOf({ licenses: [{ type: 'MIT' }, { type: 'Apache-2.0' }] })).toBe('(MIT OR Apache-2.0)');
    expect(licenceOf({ licenses: ['BSD-2-Clause'] })).toBe('BSD-2-Clause');
    expect(licenceOf({})).toBeUndefined();
    expect(evaluate('Apache-2.0 WITH LLVM-exception').ok).toBe(true);
    expect(evaluate('(MIT OR (GPL-2.0 AND ISC))').ok).toBe(true);
    expect(evaluate('GPL-2.0 AND (MIT OR ISC)').ok).toBe(false);
    expect(evaluate('MIT OR').ok).toBe(false);
  });

  it('lists runtime packages whose notable licence the notices file does not name', () => {
    const seen = [{ name: 'font', version: '1.0.0', licence: 'OFL-1.1', dev: false }, { name: 'named', version: '1.0.0', licence: 'OFL-1.1', dev: false }, { name: 'tool', version: '1.0.0', licence: 'CC-BY-4.0', dev: true }, { name: 'plain', version: '1.0.0', licence: 'MIT', dev: false }];
    expect(noticesGaps(seen, 'notices mention named here')).toEqual(['font@1.0.0: OFL-1.1']);
  });

  it('the repository lock passes today', () => {
    const r = checkLicences(JSON.parse(fs.readFileSync(path.join(repo, 'package-lock.json'), 'utf8')));
    expect(r.failures).toEqual([]);
    expect(r.seen.length).toBeGreaterThan(100);
  });

  it('validates Cargo crates under native/ with the exact same allow-list (rejecting Unicode-3.0 and copyleft)', () => {
    const ok = checkCargoLicences(repo);
    expect(ok.failures).toEqual([]);
    expect(ok.seen.map((p: { name: string }) => p.name).sort()).toEqual(['tinyjson', 'windows-link', 'windows-sys']);

    const bad = checkCargoLicences(repo, {
      runMetadata: () => ({
        workspace_members: ['lattice-process-broker 0.1.0'],
        packages: [
          { id: 'lattice-process-broker 0.1.0', name: 'lattice-process-broker', version: '0.1.0', source: null, license: 'MIT' },
          { id: 'unicode-ident 1.0.24', name: 'unicode-ident', version: '1.0.24', source: 'registry+crates', license: 'Unicode-3.0' },
          { id: 'evil-crate 0.1.0', name: 'evil-crate', version: '0.1.0', source: 'registry+crates', license: 'GPL-3.0-only' },
        ],
      }),
    });
    expect(bad.failures).toEqual([
      'cargo:unicode-ident@1.0.24: Unicode-3.0 is not on the allow-list',
      'cargo:evil-crate@0.1.0: GPL-3.0-only is copyleft (GPL-3.0)',
    ]);
  });
});
