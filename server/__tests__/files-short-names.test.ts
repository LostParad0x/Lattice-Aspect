import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../config.js';
import type { Store } from '../store.js';
import { FileService, relSegments } from '../files/service.js';

/**
 * FileService and Windows 8.3 short names (2026-11-22, the disk bridge review): a segment such as "GIT~1" can be another
 * name for ".git", and "SECRET~1.JSO" for "secrets.json". A path that reaches a refused name through its short alias
 * must be refused for reads and writes like the name itself, whether or not the file at the end exists yet.
 */

/** Whether the volume gives short names: a folder with a long name is looked up by the short name Windows would give it. */
function shortNamesOn(dir: string): boolean {
  if (process.platform !== 'win32') return false;
  fs.mkdirSync(path.join(dir, 'a-long-folder-name'));
  try { return fs.existsSync(path.join(dir, 'A-LONG~1')); } finally { fs.rmdirSync(path.join(dir, 'a-long-folder-name')); }
}

function service(root: string): FileService {
  const config = { vaultPath: '', dataDir: path.join(root, '..', 'data'), indexesDir: path.join(root, '..', 'indexes') } as unknown as AppConfig;
  const store = { state: { projects: [{ id: 'p1', name: 'P', rootPath: root, archived: false }], preferences: {} } } as unknown as Store;
  return new FileService({ config, store });
}

describe('short names in FileService', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-83-'));
  const root = path.join(dir, 'project');
  fs.mkdirSync(path.join(root, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'config'), '[core]\n');
  fs.writeFileSync(path.join(root, 'secrets.json'), '{"key":"value"}\n');
  const on = shortNamesOn(root);

  it.skipIf(!on)('refuses reading .git and a credential file through their short names', () => {
    const files = service(root);
    expect(() => files.readText('project:p1', 'GIT~1/config')).toThrow();
    expect(() => files.readText('project:p1', 'SECRET~1.JSO')).toThrow();
  });

  it.skipIf(!on)('refuses writing into .git through its short name, also when the file does not exist yet', () => {
    const files = service(root);
    expect(() => files.writeText({ root: 'project:p1', path: 'GIT~1/hooks/pre-commit', text: 'echo pwned\n', encoding: 'utf-8', eol: 'lf', baseVersion: null })).toThrow();
    expect(() => files.writeText({ root: 'project:p1', path: 'GIT~1/hooks/new/pre-push', text: 'x', encoding: 'utf-8', eol: 'lf', baseVersion: null, makeParents: true })).toThrow();
    expect(fs.existsSync(path.join(root, '.git', 'hooks', 'pre-commit'))).toBe(false);
    expect(fs.existsSync(path.join(root, '.git', 'hooks', 'new'))).toBe(false);
  });

  // The refusals above come from judging the real path, which the service did before this test existed. So a file whose own
  // long name merely looks like a short name is still an ordinary file: the text of a segment is not what is refused.
  it('still opens a file whose long name has the shape of a short name', () => {
    fs.writeFileSync(path.join(root, 'report~1.txt'), 'kept\n');
    expect(relSegments('report~1.txt')).toEqual(['report~1.txt']);
    expect(service(root).readText('project:p1', 'report~1.txt').text).toBe('kept\n');
  });
});
