import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nativeProblem } from '../../scripts/native-ready.mjs';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-native-ready-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const put = (...at: string[]) => { const f = path.join(dir, ...at, 'lattice-process-broker.exe'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); return f; };

describe('the native program before a check', () => {
  const ask = (more: Record<string, string> = {}) => nativeProblem({ cargoTarget: path.join(dir, 'cargo'), named: '', platform: 'win32', ...more });
  it('stops a check whose Rust folder is empty, and says what to run', () => {
    expect(ask()).toMatch(/is not built: .*build:broker.*Nothing was started/);
    expect(ask({ platform: 'linux' })).toBeUndefined();
  });
  it('lets it run once the program is there, or is named', () => {
    const f = put('elsewhere'); expect(ask({ named: f })).toBeUndefined(); expect(ask({ named: path.join(dir, 'gone.exe') })).toBeDefined();
    put('cargo', 'release'); expect(ask()).toBeUndefined();
  });
  it('counts a program built into the checkout only for a check that runs there', () => {
    put('repo', 'app-stage', 'native-bin');
    expect(ask({ root: path.join(dir, 'repo') })).toBeUndefined(); expect(ask()).toBeDefined();
  });
});
