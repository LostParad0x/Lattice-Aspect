import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appFor, call, tmpDir } from './helpers.js';
import { loadConfig, type AppConfig } from '../config.js';
import { setCrewNames } from '../../shared/identity.js';
import { setOwnerName } from '../lib/owner.js';
import { personalHits } from '../../scripts/check-personal.mjs';

/**
 * A stranger's first start (upgrade plan 5.1, docs/SCRUB.md): the service on an empty data folder with loadConfig's own
 * defaults, nothing named in the environment. It must assume nobody: no vault, no owner's name, no crew, no model
 * server, no project folder, and nothing in what it answers that names one person's PC, account or network.
 *
 * Only three things differ from a real first start, all so the test touches nothing of this PC: the agent CLIs are names
 * that exist nowhere (no real CLI is run or probed), the indexes folder is under this test's root, and the unconfigured
 * Local address is a closed port after the defaults were read (nothing probes a model server this PC may have).
 * Attachments stay in the test's folder.
 */

const CREW = /\b(?:aura|orion|nova|polaris|kepler|odyssey|nebula|vega)\b/i;
const ENV = ['AGENTIC_OS_VAULT', 'AGENTIC_OS_OWNER', 'AGENTIC_OS_STRATA_URL', 'AGENTIC_OS_DATA', 'AGENTIC_OS_INDEXES', 'AGENTIC_OS_WORKTREES', 'AGENTIC_OS_ATTACHMENTS', 'AGENTIC_OS_MODULES_OFF', 'AGENTIC_OS_PORT'];
const NOWHERE = 'definitely-not-a-real-binary-aos';

let saved: Record<string, string | undefined> = {};
let config: AppConfig;
let defaults: { endpoints: unknown; configured: unknown; hermesModel: boolean };
let h: ReturnType<typeof appFor>;
let dataDir = '';

beforeAll(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  const root = tmpDir('aos-fresh-');
  dataDir = path.join(root, 'data');
  config = loadConfig({ repoRoot: root, dataDir, indexesDir: path.join(root, 'indexes'), providers: { claudeBinary: NOWHERE, codexBinary: `${NOWHERE}2`, antigravityBinary: `${NOWHERE}3`, grokBinary: `${NOWHERE}4`, cursorBinary: `${NOWHERE}5`, opencodeBinary: `${NOWHERE}6`, hermesBinary: `${NOWHERE}7`, allowManagedSessions: true } as AppConfig['providers'] });
  defaults = { endpoints: config.local?.endpoints, configured: config.local?.configured, hermesModel: !!config.local?.hermesModelUrl };
  config.local = { ...config.local!, strataUrl: 'http://127.0.0.1:9' };
  config.attachments = { root: path.join(root, 'attachments') };
  h = appFor(config);
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  setCrewNames(false);
  setOwnerName(null);
});

/** What an answer says once this PC's own home and temp folders (where the test's folders live) are taken out. */
function answerText(json: unknown): string {
  let text = JSON.stringify(json);
  for (const own of [os.tmpdir(), os.homedir()]) text = text.split(JSON.stringify(own).slice(1, -1)).join('<own>');
  return text;
}

function expectNobody(json: unknown): void {
  const text = answerText(json);
  expect(personalHits(text)).toEqual([]);
  expect(text).not.toMatch(CREW);
  expect(text).not.toMatch(/\bRobin\b/);
  // the first owner's model servers, which version 0 files still read (server/config/legacy-v0.ts), never reach a new start
  for (const his of ['F:\\\\', 'Local AI', 'qwen38', 'start-strata', 'R9700']) expect(text, his).not.toContain(his);
}

describe('a first start on an empty data folder', () => {
  it('reads no configuration and assumes none: no vault, owner, crew, model server or news', () => {
    expect(config.configFile).toMatchObject({ exists: false, problems: [] });
    expect(config).toMatchObject({ vaultPath: null, ownerName: null, remoteAgents: false, news: { enabled: false } });
    expect(defaults).toEqual({ endpoints: [], configured: false, hermesModel: false });
    expect(config.roots).not.toContain(undefined);
    expect(fs.existsSync(path.join(dataDir, 'config.json'))).toBe(false);
  });

  it('health names no owner, no crew and no vault', async () => {
    const r = await call(h.app, 'GET', '/api/health');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ owner: null, remoteAgents: false, vault: { available: false, path: null } });
    expectNobody(r.json);
  });

  it('the workspace holds no project, no project folder and no session of anyone', async () => {
    const r = await call(h.app, 'GET', '/api/workspace');
    expect(r.status).toBe(200);
    expect(r.json.projects).toEqual([]);
    expectNobody(r.json);
  });

  it('the agents list holds nobody\'s sessions and no crew', async () => {
    const r = await call(h.app, 'GET', '/api/agents');
    expect(r.status).toBe(200);
    expect(r.json.agents ?? []).toEqual([]);
    expectNobody(r.json);
  });

  it('the Local endpoints list is empty: no model server is assumed', async () => {
    const r = await call(h.app, 'GET', '/api/local/endpoints');
    expect(r.status).toBe(200);
    expect(r.json.endpoints).toEqual([]);
    expectNobody(r.json);
  });

  it('the first-run setup is due, with no notes folder and no project', async () => {
    const r = await call(h.app, 'GET', '/api/setup');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ due: true, projects: 0, vault: { path: null, available: false } });
    expectNobody(r.json);
  });

  it('the vault\'s projects folder comes from the layout the vault names, not from a folder name in the page', async () => {
    const data = tmpDir('aos-fresh-layout-data-'), vault = tmpDir('aos-fresh-layout-vault-');
    fs.mkdirSync(path.join(vault, 'Work'));
    fs.mkdirSync(path.join(vault, '03 - Projects'));
    fs.writeFileSync(path.join(vault, 'Work', 'Lantern.md'), '# Lantern\n');
    fs.writeFileSync(path.join(vault, '03 - Projects', 'Other.md'), '# Other\n');
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ configVersion: 1, vaultPath: vault, vault: { layout: { projects: 'Work' } } }));
    const own = loadConfig({ repoRoot: data, dataDir: data, providers: config.providers });
    own.local = { ...own.local!, strataUrl: 'http://127.0.0.1:9' };
    own.attachments = { root: path.join(data, 'attachments') };
    const app = appFor(own).app;
    const r = await call(app, 'GET', '/api/vault/notes?layout=projects');
    expect(r.status).toBe(200);
    expect(r.json.notes.map((n: { path: string }) => n.path)).toEqual(['Work/Lantern.md']);
    // a layout that names no projects folder lists nothing and says why
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ configVersion: 1, vaultPath: vault, vault: { layout: { projects: null } } }));
    const none = loadConfig({ repoRoot: data, dataDir: data, providers: config.providers });
    none.local = { ...none.local!, strataUrl: 'http://127.0.0.1:9' };
    none.attachments = { root: path.join(data, 'attachments-2') };
    const r2 = await call(appFor(none).app, 'GET', '/api/vault/notes?layout=projects');
    expect(r2.json).toMatchObject({ available: true, notes: [], message: expect.stringMatching(/names no projects folder/) });
  });
});
