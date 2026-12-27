import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AboutPage } from '../settings/AboutPage';
import { searchSettings } from '../settings/catalog';

const file = (name: string) => readFileSync(new URL('../../../../' + name, import.meta.url), 'utf8').replace(/\r/g, '');
const words = (s: string) => s.replace(/\s+/g, ' ').trim();
const draw = (version: string) => words(renderToStaticMarkup(createElement(AboutPage, { version }))
  .replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'"));
const beta = words(file('client/src/workspaces/settings/beta-notice.txt'));

describe('the release notices', () => {
  it('shows the first twelve characters of the running build id and labels a mismatch', () => {
    const buildId = 'db016b6376c1' + 'a'.repeat(52);
    const render = (id?: string, stale = false) => renderToStaticMarkup(createElement(AboutPage, { version: '1.0.0-beta.1', buildId: id, stale }));
    expect(render(buildId)).toContain('Build db016b6376c1');
    expect(render(buildId)).not.toContain(buildId);
    expect(render(buildId, true)).toContain('Service build db016b6376c1');
    expect(render('malformed')).not.toContain('malformed');
    expect(render()).not.toContain('Build undefined');
  });

  it('keeps the GNU text intact and includes the exact same additional permission and trademarks', () => {
    const licence = file('LICENSE');
    const at = licence.indexOf('Additional permission under GNU AGPL version 3 section 7');
    expect(at).toBe(34524);
    expect(createHash('sha256').update(licence.slice(0, 34523)).digest('hex')).toBe('0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0');
    const permission = words(licence.slice(at));
    const readme = file('README.md').split('## Licence')[1]!.split('## Security')[0]!;
    const marks = words(readme.slice(readme.indexOf('Lattice Aspect™')));
    const notice = words(readme.split('See [LICENSE]')[0]!);
    const third = words(file('THIRD_PARTY_NOTICES.md'));
    expect(third).toContain(permission);
    expect(third).toContain(marks);
    expect(marks).toContain('emblem');
    expect(notice).toContain('The Lattice Aspect Authors');
    expect(notice).not.toContain('any later version');
    for (const v of ['1.0.0-beta.1', '1.0.0']) {
      const about = draw(v);
      for (const s of [permission, marks, notice]) expect(about).toContain(s);
    }
    expect(JSON.parse(file('package.json')).license).toBe('AGPL-3.0-only');
    expect(JSON.parse(file('package-lock.json')).packages[''].license).toBe('AGPL-3.0-only');
    expect(JSON.parse(file('electron-builder.v2.json')).extraResources).toContainEqual({ from: 'LICENSE', to: 'LICENSE' });
  });

  it('shows the same beta notice in Setup, About and the download note for the beta only', () => {
    const setup = file('desktop/installer-v2.nsh');
    const lines = [...setup.matchAll(/!define MUI_WELCOMEPAGE_(?:TITLE|TEXT) "([^"]+)"/g)].map((m) => m[1]);
    expect(words(lines.join(' ').replaceAll('$\\r$\\n', ' '))).toBe(beta);
    expect(setup).toContain('!searchparse /noerrors "v${VERSION}" "v1.0.0-beta." LATTICE_PRIVATE_BETA');
    expect(setup).toMatch(/!ifdef LATTICE_PRIVATE_BETA\s+!macro customWelcomePage[\s\S]*?!insertmacro MUI_PAGE_WELCOME\s+!macroend\s+!endif/);
    for (const version of ['1.0.0-beta.1', '1.0.0-beta.22']) {
      expect(draw(version)).toContain(version);
      expect(draw(version)).toContain(beta);
      expect(draw(version)).toContain(`Source code for ${version}`);
      expect(draw(version)).not.toMatch(/not public|private beta/i);
      // the licence covers every copy, beta or not (the owner, 2026-12-23): no notice may take back what it gives
      expect(draw(version)).toContain('That licence covers every copy, this beta included.');
      expect(draw(version)).not.toMatch(/All rights reserved|do not copy|pass it on|from the public release on/i);
    }
    for (const v of ['1.0.0', '1.0.0-beta.0', '1.0.1-beta.4', '11.0.0-beta.3', '']) {
      expect(draw(v)).not.toContain('early build for testing');
    }
  });

  it('links the source of exactly this version, and where to report a problem', () => {
    const html = (version: string) => renderToStaticMarkup(createElement(AboutPage, { version }));
    const repository = 'https://github.com/LostParad0x/Lattice-Aspect';
    for (const v of ['1.0.0-beta.18', '1.0.0']) expect(html(v)).toContain(`href="${repository}/tree/v${v}"`);
    // a copy built from the source by hand has no version of ours: the repository itself, never a made-up tag
    expect(html('')).toContain(`href="${repository}"`);
    expect(html('')).not.toContain('/tree/v');
    expect(html('1.0.0')).toContain(`href="${repository}/issues"`);
  });

  it('finds Source and the licence without enabling a module', () => {
    const scope = { moduleOn: () => false, desktop: false, setup: false };
    for (const term of ['source', 'agpl', 'license']) expect(searchSettings(term, scope).some((g) => g.category.id === 'about')).toBe(true);
  });
});
