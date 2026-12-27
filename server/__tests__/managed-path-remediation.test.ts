import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeToolAllowed } from '../agents/managed/claude.js';
import { canonicalGrant, confinedGrant } from '../agents/managed/codex.js';
import type { RuntimeSpec } from '../agents/managed/contract.js';

afterEach(() => vi.restoreAllMocks());
const fixture = () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-remediation-path-'));
  fs.mkdirSync(path.join(cwd, '.git', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'ordinary'));
  fs.writeFileSync(path.join(cwd, '.env'), 'SYNTHETIC_VALUE=fixture');
  fs.writeFileSync(path.join(cwd, 'ordinary', 'a.txt'), 'ordinary');
  const spec: RuntimeSpec = { osId: 'fixture', actionId: 'action', cwd, text: '', config: { model: 'fixture', policy: 'workspace', trustRuntime: true } };
  const grant = (file: string) => confinedGrant(spec, { network: null, fileSystem: { read: null, write: [file] } });
  return { cwd, spec, grant };
};

describe('H1 H2 L7 L13 managed path policy corrections', () => {
  it('refuses ambiguous alias, stream, expansion and protected names in both adapters', () => {
    const { cwd, spec, grant } = fixture();
    const names = ['.env::$DATA', '.git::$INDEX_ALLOCATION/hooks/pre-commit', 'GIT~1/hooks/pre-commit', 'ENV~1', 'CODEX~1/config.toml', 'CREDEN~1.JSO', '.git /config', 'ordinary./a.txt', '~/.ssh/config', '.git-credentials', '_netrc', '.ssh/config', 'id_ecdsa', 'id_dsa', '.envrc', 'auth.json', 'login.ppk', '.pypirc', 'secret.tfvars', '.codex/auth.json'];
    for (const name of names) {
      expect(claudeToolAllowed(spec, 'Read', { file_path: name }), name).toBeTruthy();
      expect(claudeToolAllowed(spec, 'Write', { file_path: name, content: 'fixture' }), name).toMatch(/path|scope|protected|work location/i);
      expect(grant(path.join(cwd, name)), name).toBe(false);
    }
    expect(claudeToolAllowed(spec, 'Glob', { pattern: '{..,x}/*' })).toBeTruthy();
    expect(claudeToolAllowed(spec, 'Read', { file_path: 'ordinary/a.txt' })).toBeUndefined();
    expect(claudeToolAllowed(spec, 'Grep', { path: 'ordinary/a.txt', pattern: 'x' })).toBeUndefined();
    expect(claudeToolAllowed(spec, 'Write', { file_path: 'ordinary/new/file.txt', content: 'fixture' })).toBeUndefined();
    expect(grant(path.join(cwd, 'ordinary', 'new.txt'))).toBe(true);
  });

  it('checks canonical junction targets and prospective writes, not only their spelling', () => {
    const { cwd, spec, grant } = fixture();
    fs.symlinkSync(path.join(cwd, '.git'), path.join(cwd, 'hidden'), 'junction');
    const readLink = vi.spyOn(fs, 'readlinkSync');
    expect(claudeToolAllowed(spec, 'Write', { file_path: 'hidden/hooks/new-hook', content: 'fixture' })).toMatch(/path|scope|protected|work location/i);
    expect(readLink).toHaveBeenCalled();
    expect(grant(path.join(cwd, 'hidden', 'hooks', 'new-hook'))).toBe(false);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-remediation-outside-'));
    fs.symlinkSync(outside, path.join(cwd, 'outside'), 'junction');
    expect(claudeToolAllowed(spec, 'Read', { file_path: 'outside/new-file' })).toBeTruthy();
    expect(grant(path.join(cwd, 'outside', 'new-file'))).toBe(false);
  });
  it('returns canonical ordinary targets and bounds entry counts before filesystem access', () => {
    const { cwd, spec } = fixture(); fs.symlinkSync(path.join(cwd, 'ordinary'), path.join(cwd, 'ordinary-alias'), 'junction');
    const selected = canonicalGrant(spec, { network: null, fileSystem: { read: null, write: [path.join(cwd, 'ordinary-alias', 'new.txt')] } });
    expect(selected?.write).toEqual([path.join(fs.realpathSync.native(path.join(cwd, 'ordinary')), 'new.txt')]);
    const stat = vi.spyOn(fs, 'lstatSync'); expect(canonicalGrant(spec, { network: null, fileSystem: { read: null, write: Array(33).fill(path.join(cwd, 'ordinary', 'a.txt')) } })).toBeUndefined(); expect(stat).not.toHaveBeenCalled();
  });

  it('rejects all network/device forms and drive-relative input before ANY filesystem call', () => {
    const { spec, grant } = fixture();
    const calls: string[] = [];
    // Every relevant entry point is replaced BEFORE calling the affected policy. No network path is touched.
    for (const name of ['statSync', 'lstatSync', 'existsSync', 'openSync', 'readFileSync'] as const) vi.spyOn(fs, name).mockImplementation(((p: unknown) => { calls.push(`${name}:${String(p)}`); throw new Error('No filesystem permitted by this test'); }) as any);
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: unknown) => { calls.push(`realpath:${String(p)}`); throw new Error('No filesystem permitted by this test'); }) as any);
    const paths = ['\\\\collector.invalid\\share\\notes.txt', '//collector.invalid/share/out.txt', '\\\\?\\C:\\safe\\file', '\\\\.\\pipe\\runtime', 'C:relative', '\\rooted', 'NUL', 'C:\\safe\\file::$DATA', 'x'.repeat(2049)];
    for (const raw of paths) {
      for (const [tool, input] of [['Read', { file_path: raw }], ['Grep', { path: raw, pattern: 'fixture' }], ['Write', { file_path: raw, content: 'fixture' }], ['Edit', { file_path: raw, old_string: 'old', new_string: 'new' }]] as const) expect(claudeToolAllowed(spec, tool, input), `${tool} ${raw.slice(0, 40)}`).toMatch(/path|scope|protected|work location/i);
      expect(grant(raw)).toBe(false);
    }
    expect(calls).toEqual([]);
  });
});
