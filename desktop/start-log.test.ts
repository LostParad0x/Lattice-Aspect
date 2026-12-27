import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { START_LOG_MAX_BYTES, StartLog, startLogText } from './start-log.js';

const made: string[] = [];
const file = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-log-')); made.push(dir); return path.join(dir, 'logs', 'start.log'); };
afterEach(() => { for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe('the start log', () => {
  it('writes a failed start with its reason, and neither the home folder nor a key', () => {
    const f = file(), log = new StartLog(f, 'C:\\Users\\Someone');
    log.write('start', 'Lattice Aspect 1.0.0-beta.14');
    log.error('could not start', new Error('EACCES: C:\\Users\\Someone\\AppData\\x, c:/users/someone/y, ANTHROPIC_API_KEY=sk-ant-api03-' + 'a'.repeat(40)));
    const text = fs.readFileSync(f, 'utf8');
    expect(text).toContain('start: Lattice Aspect 1.0.0-beta.14');
    expect(text).toContain('could not start: Error: EACCES: ~\\AppData\\x, ~/y');
    expect(text.toLowerCase()).not.toContain('someone');
    expect(text).not.toContain('a'.repeat(40));
    expect(text.trim().split('\n')).toHaveLength(2);
  });

  it('stays under its cap and keeps the newest lines whole', () => {
    const f = file(), log = new StartLog(f);
    for (let i = 0; i < 80; i++) log.write('line ' + i, 'x'.repeat(5000));
    const text = fs.readFileSync(f, 'utf8');
    expect(Buffer.byteLength(text)).toBeLessThan(START_LOG_MAX_BYTES + 6100);
    expect(text).toContain('line 79');
    expect(text).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('never throws: a place it cannot write is left alone', () => {
    const f = file(); fs.mkdirSync(path.dirname(path.dirname(f)), { recursive: true }); fs.writeFileSync(path.dirname(f), 'a file where the folder goes');
    expect(() => new StartLog(f).write('start')).not.toThrow();
    expect(() => new StartLog(file()).write('start', () => { throw new Error('no version'); })).not.toThrow();
    expect(startLogText('one\r\n  two')).toBe('one | two');
  });
});
