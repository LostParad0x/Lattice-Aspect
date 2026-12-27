import { afterEach, describe, expect, it, vi } from 'vitest';
vi.hoisted(() => { process.kill = (() => { throw Error('Host termination forbidden'); }) as typeof process.kill; globalThis.fetch = (() => { throw Error('Network forbidden'); }) as typeof fetch; });
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../agents/redact.js';
import { prepareContext } from '../agents/managed/context.js';
import { quoteAgentText } from '../orchestration/handoff.js';
import { parseLines, readLines } from '../agents/transcripts.js';
import { managedScratch } from '../agents/managed/scratch.js';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'st-content-'));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const ordinary = ['const token = await getToken();', 'sign(token: string)', 'token === undefined', 'os.environ["SECRET_KEY"]', '${{ secrets.GITHUB_TOKEN }}', 'Implement password reset.', '- default password is admin', '> default password reset is available.', '"Machine learning improves password reset."', 'default password reset is available.'];
const secrets = ['AWS_SECRET_ACCESS_KEY=SYNTHETICSECRET', 'SECRET_KEY=SYNTHETICSECRET', 'GITHUB_TOKEN=SYNTHETICSECRET', '{"token":"SYNTHETICSECRET"}', "const token = 'SYNTHETICSECRET';", 'password: SYNTHETICSECRET', 'postgresql://user:SYNTHETICSECRET@fixture.invalid/db', 'machine fixture.invalid login user password SYNTHETICSECRET', 'MACHINE fixture.invalid LOGIN user PASSWORD SYNTHETICSECRET', 'DEFAULT\n LOGIN user\n PASSWORD SYNTHETICSECRET', '+machine fixture.invalid login user password SYNTHETICSECRET', JSON.stringify({ netrc: 'MACHINE fixture.invalid\nLOGIN user\nPASSWORD SYNTHETICSECRET' })];
describe('R3-M6/L12/L13 content fidelity through the actual shared paths', () => {
  it.each(ordinary)('preserves %s exactly', text => {
    expect(redactSecrets(text)).toBe(text);
    const session = { id: 'synthetic', cwd: temp(), projectId: 'p' } as any;
    const packet = JSON.parse(prepareContext(session, [{ kind: 'file', root: 'project:p', path: 'example.ts', reason: 'Selected code' }], text, { readText: () => ({ text, version: 'one' }) } as any, {} as any).text);
    expect(packet.userInstructions).toBe(text); expect(packet.resources[0].content).toBe(text);
    expect(quoteAgentText(text)).toBe('> ' + text);
    const file = path.join(session.cwd, 'fixture.jsonl'); fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n');
    expect(parseLines('claude', readLines(file, 0, fs.statSync(file).size).lines, {})[0]?.text).toBe(text);
  });
  it.each(secrets)('redacts the synthetic literal in %s on every path', text => {
    expect(redactSecrets(text)).not.toContain('SYNTHETICSECRET'); expect(quoteAgentText(text)).not.toContain('SYNTHETICSECRET');
    const session = { id: 'synthetic', cwd: temp(), projectId: 'p' } as any;
    expect(prepareContext(session, [], text, {} as any, {} as any).text).not.toContain('SYNTHETICSECRET');
    const file = path.join(session.cwd, 'fixture.jsonl'); fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n');
    expect(parseLines('claude', readLines(file, 0, fs.statSync(file).size).lines, {})[0]?.text).not.toContain('SYNTHETICSECRET');
  });
  it('keeps a large repeated code/prose corpus literal', () => { const text = ordinary.join('\n').repeat(5000); expect(redactSecrets(text)).toBe(text); });
});
describe('R3-L1/L2 scratch construction', () => {
  it('uses bounded staging names with a formerly failing 120-character TEMP and preserves its exact creation intent', () => {
    const base = temp(), longer = path.join(base, 'x'.repeat(Math.max(1, 120 - base.length - 1))); fs.mkdirSync(longer);
    vi.stubEnv('TEMP', longer); vi.stubEnv('TMP', longer);
    const data = path.join(base, 'data'), root = managedScratch(data, 'a'.repeat(32), 'intent', []);
    expect(root.startsWith(longer)).toBe(true); expect(managedScratch(data, 'a'.repeat(32), 'intent', [])).toBe(root);
  });
  it('refuses an excessive effective path before an intent, mkdir or Git side effect', () => {
    const base = temp(), longer = path.join(base, 'x'.repeat(190 - base.length)); fs.mkdirSync(longer);
    vi.stubEnv('TEMP', longer); vi.stubEnv('TMP', longer);
    const mkdir = vi.spyOn(fs, 'mkdirSync'); expect(() => managedScratch(path.join(base, 'data'), 'b'.repeat(32), 'intent', [])).toThrow(/path budget/); expect(mkdir).not.toHaveBeenCalled();
  });
  it('makes the folder in the app\'s own work folder, not the temp folder, and finishes one begun in temp where it began', () => {
    const base = temp(), data = path.join(base, 'data'), work = path.join(base, 'local', 'work');
    const made = managedScratch(data, 'e'.repeat(32), 'intent', [], work);
    expect(made.startsWith(work + path.sep)).toBe(true); expect(fs.existsSync(path.join(made, '.git'))).toBe(true);
    expect(managedScratch(data, 'e'.repeat(32), 'intent', [], work)).toBe(made);
    const older = managedScratch(data, 'f'.repeat(32), 'intent', []);
    expect(older.startsWith(work)).toBe(false); expect(managedScratch(data, 'f'.repeat(32), 'intent', [], work)).toBe(older);
    expect(() => managedScratch(data, 'a'.repeat(32), 'intent', [path.join(base, 'local')], work)).toThrow(/overlaps protected/);
  });
  it('retries transient Windows EPERM on the same marked staging directory', () => {
    const base = temp(), rename = fs.renameSync.bind(fs); let attempts = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (path.basename(String(from)).startsWith('.p-') && ++attempts <= 2) throw Object.assign(Error('synthetic EPERM'), { code: 'EPERM' }); rename(from, to); });
    const root = managedScratch(path.join(base, 'data'), 'c'.repeat(32), 'intent', []); expect(attempts).toBe(3); expect(fs.existsSync(path.join(root, '.git'))).toBe(true);
  });
  it('does not retry a nontransient rename failure or adopt an unrelated destination', () => {
    const base = temp(), rename = fs.renameSync.bind(fs); let attempts = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (path.basename(String(from)).startsWith('.p-')) { attempts++; fs.mkdirSync(to); fs.writeFileSync(path.join(String(to), 'unrelated.txt'), 'keep'); throw Object.assign(Error('synthetic EPERM'), { code: 'EPERM' }); } rename(from, to); });
    expect(() => managedScratch(path.join(base, 'data'), 'd'.repeat(32), 'intent', [])).toThrow(/destination changed/); expect(attempts).toBe(1);
  });
});
