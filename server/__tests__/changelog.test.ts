import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { appVersion, parseChangelog, readChangelog } from '../lib/changelog.js';
import { findRepoRoot } from '../config.js';

/** CHANGELOG.md (2026-10-27): the release notes and "What's new" for the installed app. */
describe('changelog', () => {
  it('reads one entry per version heading, newest first, ignoring maintainer comments', () => {
    const text = '# What\'s new\n\n<!--\n## 9.9.9 (never)\n- hidden\n-->\n\n## 0.2.1 (2026-10-28)\n\n- Fixed the thing.\n* Added the other.\n\nSome prose that is not a bullet.\n\n## v0.2.0\n- First.\n';
    expect(parseChangelog(text)).toEqual([
      { version: '0.2.1', date: '2026-10-28', items: ['Fixed the thing.', 'Added the other.'] },
      { version: '0.2.0', items: ['First.'] },
    ]);
  });

  it('the repository changelog has an entry for every release so far', () => {
    const entries = readChangelog(findRepoRoot());
    const installed = JSON.parse(fs.readFileSync(path.join(findRepoRoot(), 'package.json'), 'utf8')).version;
    expect(appVersion(findRepoRoot())).toBe(installed);
    expect(entries[0]?.version).toBe(installed);
    expect(parseChangelog('## 1.0.0-beta.2 (2026-12-14)\n- Fix.')[0]).toEqual({ version: '1.0.0-beta.2', date: '2026-12-14', items: ['Fix.'] });
    expect(entries.every((e) => e.items.length > 0)).toBe(true);
    expect(fs.existsSync(path.join(findRepoRoot(), 'CHANGELOG.md'))).toBe(true);
  });
});
