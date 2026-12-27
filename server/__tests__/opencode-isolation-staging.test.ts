import { fixtureProbeCustody } from './fixtures/opencode-probe-custody.js';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { verifyOpenCodeProjectIsolation } from '../agents/managed/opencode-isolation.js';
import { gitExecutable, GIT_READ_ENV } from '../lib/git-safety.js';
import { isInside } from '../lib/paths.js';
import * as runtimeProbe from '../agents/managed/opencode-probe-runtime.js';
import { probeOwnerRefusal } from '../agents/managed/opencode-probe-owner.js';

vi.mock('../agents/managed/json-rpc.js', () => ({
  JsonRpcProcess: class {
    constructor() { throw new Error('The staging fixture does not launch a runtime'); }
  },
}));

const fixture = path.join(__dirname, 'fixtures', 'fake-opencode.mjs');
const binary = { path: process.execPath, prefixArgs: [fixture], needsShell: false };
const pin = () => Object.assign(() => {}, { identity: randomUUID(), verify: async () => {} });

describe.skipIf(process.platform !== 'win32')('OpenCode project isolation staging', () => {
  it('refuses a cold check without a custody record before allocating or starting either leg', async () => {
    const prepare = vi.fn(() => ({}));
    const leg = vi.spyOn(runtimeProbe, 'runOpenCodeIsolationProbe');
    try {
      await expect(verifyOpenCodeProjectIsolation(binary, pin(), os.tmpdir(), prepare, { standIn: true })).rejects.toThrow(/only run the OpenCode safety check for a message sent from the agent/);
      expect(prepare).not.toHaveBeenCalled();
      expect(leg).not.toHaveBeenCalled();
    } finally { leg.mockRestore(); }
  });

  it('stages distinct outer and project fixtures on opposite sides of the project Git root', async () => {
    const sandbox = fs.realpathSync.native(os.tmpdir());
    const workspace = fs.mkdtempSync(path.join(sandbox, 'workspace-'));
    fs.mkdirSync(path.join(workspace, '.git'));
    const git = gitExecutable({ PATH: process.env.PATH })!;
    expect(git).toBeDefined();
    const gitRoots: string[] = [], modes: string[][] = [];
    const prepare = vi.fn((home: string) => {
      const root = path.dirname(home);
      const outer = path.join(root, 'outer'), project = path.join(outer, 'project');
      for (const cwd of [root, outer, project]) {
        const result = execFileSync(git, ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', windowsHide: true, timeout: 5_000,
          env: { ...GIT_READ_ENV, SYSTEMROOT: process.env.SYSTEMROOT, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_CEILING_DIRECTORIES: path.dirname(root) } });
        gitRoots.push(fs.realpathSync.native(result.trim()));
      }
      for (const dir of [outer, project]) {
        const config = path.join(dir, '.opencode');
        modes.push([
          ...['opencode.json', 'opencode.jsonc', path.join('.opencode', 'opencode.json')].flatMap(name => Object.keys(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).agents)),
          ...fs.readdirSync(path.join(config, 'agents')).map(name => path.basename(name, '.md')),
        ]);
      }
      throw new Error('Stop before ACP starts');
    });
    await expect(verifyOpenCodeProjectIsolation(binary, pin(), workspace, prepare, { standIn: true, custody: fixtureProbeCustody() })).rejects.toThrow('could not verify project configuration isolation');
    const root = path.dirname(prepare.mock.calls[0]![0]);
    expect(path.basename(root)).toMatch(/^\.opencode-isolation-/);
    expect(path.dirname(root)).toBe(path.join(sandbox, 'Lattice Aspect', 'OpenCode probes'));
    expect(prepare).toHaveBeenCalledOnce();
    const outer = path.join(root, 'outer'), project = path.join(outer, 'project');
    expect(gitRoots).toEqual([root, root, project]);
    expect(isInside(project, outer)).toBe(false);
    expect(modes).toEqual(['outer', 'project'].map(level => ['json', 'jsonc', 'directory', 'agent'].map(source =>
      expect.stringMatching(new RegExp(`^lattice-probe-[a-f0-9]{8}-${level}-${source}$`)))));
    expect(isInside(sandbox, root)).toBe(true);
    expect(isInside(workspace, root)).toBe(false);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('shares one pending check and refuses extra callers and distinct executable keys', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
    const identity = pin(), prepare = vi.fn(() => { throw new Error('Stop before ACP starts'); });
    const waiting = Array.from({ length: 16 }, () => verifyOpenCodeProjectIsolation(binary, identity, workspace, prepare, { standIn: true, custody: fixtureProbeCustody() }));
    const results = Promise.allSettled(waiting);
    await expect(verifyOpenCodeProjectIsolation(binary, identity, workspace, prepare, { standIn: true, custody: fixtureProbeCustody() })).rejects.toThrow('Too many callers');
    await expect(verifyOpenCodeProjectIsolation(binary, pin(), workspace, prepare, { standIn: true, custody: fixtureProbeCustody() })).rejects.toThrow('is still running');
    expect((await results).every(result => result.status === 'rejected')).toBe(true);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it('lets another agent use a proven executable while fencing only new checks and the originating agent', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
    const verified = pin(), unverified = pin();
    const owner = { id: 'retained-agent', name: 'Previous agent' };
    const other = { id: 'other-agent', name: 'Other agent' };
    const custody = (agent = other, blocked = false) => ({ agent, blocked: () => blocked, reserve() {}, clear() {}, retain() {} });
    const prepare = vi.fn(() => ({}));
    const run = vi.spyOn(runtimeProbe, 'runOpenCodeIsolationProbe').mockImplementation(async ({ launch, env }) => {
      if (env.OPENCODE_CONFIG_PROJECT_DISABLE === 'false') {
        const root = path.dirname(path.dirname(launch));
        for (const name of ['outer', 'project']) fs.writeFileSync(path.join(root, `${name}-plugin-loaded`), 'loaded');
      }
    });
    const shared = vi.spyOn(runtimeProbe, 'assertOpenCodeProbeResolved');
    try {
      const verify = (identity = verified, ownerCustody = custody()) => verifyOpenCodeProjectIsolation(binary, identity, workspace, prepare, { standIn: true, custody: ownerCustody });
      await verify();
      expect(run.mock.calls.map(([{ env }]) => [env.OPENCODE_CONFIG_PROJECT_DISABLE, env.OPENCODE_DISABLE_FILEWATCHER])).toEqual([
        ['false', 'true'], ['true', 'true'],
      ]);
      shared.mockImplementation(() => { throw probeOwnerRefusal(owner, 'held'); });
      await expect(verify()).resolves.toBeUndefined();
      await expect(verify(unverified)).rejects.toThrow(/Previous agent.*Stop this program/);
      await expect(verify(verified, custody(owner, true))).rejects.toThrow(/Previous agent.*earlier run of the app.*also checks it with Windows/);
      expect(run).toHaveBeenCalledTimes(2);
      shared.mockRestore();
      await expect(verify(unverified)).resolves.toBeUndefined();
      expect(run).toHaveBeenCalledTimes(4);
    } finally { run.mockRestore(); shared.mockRestore(); }
  }, 30_000);
});
