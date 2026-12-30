import { describe, expect, it } from 'vitest';
import { codexCommandEscalation, codexEscalationAnswer, codexFileEdits, codexFileEscalation } from '../agents/managed/codex-escalation.js';

// What a Codex agent asks when something must leave its sandbox (2026-12-30): Allow once where the card shows it whole.
const cwd = 'C:\\work\\copy', open = { restricted: false, cwd }, restricted = { restricted: true, cwd };

describe('codex escalation', () => {
  it('offers Allow once for a command it can show, and says what allowing it means', () => {
    const e = codexCommandEscalation({ kind: 'command', command: 'npm.cmd test', reason: 'Run the tests', cwd }, open);
    expect(e.decisions).toEqual(['allow-once', 'deny', 'cancel']);
    expect(e.parts).toMatchObject({ about: 'Run the tests', command: 'npm.cmd test' });
    expect(e.parts!.notes!.join(' ')).toMatch(/runs once outside Codex’s sandbox, as you.*use the internet/);
    expect(e.detail).toContain('npm.cmd test');
    expect(codexCommandEscalation({ command: 'x', cwd: 'C:\\other', networkApprovalContext: { host: 'example.com', protocol: 'https' } }, open).parts!.notes).toEqual(expect.arrayContaining(['Runs in C:\\other', 'It asks to reach example.com.']));
  });
  it('never offers it in Project Restricted, or for a command the card cannot show whole', () => {
    expect(codexCommandEscalation({ command: 'npm test' }, restricted)).toMatchObject({ decisions: ['deny', 'cancel'], detail: expect.stringContaining('Project Restricted') });
    for (const p of [{}, { command: ' ' }, { command: 'x'.repeat(4001) }, { kind: 'writeStdin', command: 'npm test' }]) expect(codexCommandEscalation(p, open).decisions).toEqual(['deny', 'cancel']);
  });
  it('offers it for a file change only when the files are known, and never for a folder from now on', () => {
    const edits = codexFileEdits({ type: 'fileChange', id: 'f1', changes: [{ path: 'C:\\else\\a.txt', kind: { type: 'update', move_path: null }, diff: '-old\n+new' }] });
    const e = codexFileEscalation({ reason: 'Write outside' }, { restricted: false, edits });
    expect(e.decisions).toEqual(['allow-once', 'deny', 'cancel']);
    expect(e.detail).toContain('Change C:\\else\\a.txt\n-old\n+new');
    expect(codexFileEscalation({}, { restricted: false }).decisions).toEqual(['deny', 'cancel']);
    expect(codexFileEscalation({}, { restricted: true, edits }).decisions).toEqual(['deny', 'cancel']);
    expect(codexFileEscalation({ grantRoot: 'C:\\' }, { restricted: false, edits }).decisions).toEqual(['deny', 'cancel']);
    const long = codexFileEscalation({}, { restricted: false, edits: [{ path: 'C:\\b', kind: 'add', diff: 'x'.repeat(9000) }] });
    expect(long).toMatchObject({ decisions: ['allow-once', 'deny', 'cancel'], detail: expect.stringContaining('too long to show') });
    // one file it cannot read leaves the whole change unknown
    expect(codexFileEdits({ type: 'fileChange', changes: [{ path: 'a', kind: { type: 'add' }, diff: '' }, { kind: { type: 'add' } }] })).toBeUndefined();
  });
  it('answers in Codex’s one-time words only', () => {
    expect((['allow-once', 'deny', 'cancel', 'allow-agent'] as const).map(codexEscalationAnswer)).toEqual(['accept', 'decline', 'cancel', 'decline']);
  });
});
