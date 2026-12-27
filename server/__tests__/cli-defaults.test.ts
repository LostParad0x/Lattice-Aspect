import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { agySettingsDefaults, claudeSettingsDefaults, codexConfigDefaults, grokConfigDefaults, ownerDefaults, ownerEffortFor, resolveCliDefaults, type CliDefaultSources } from '../agents/managed/cli-defaults.js';
import { cliEffortFor, defaultEffortChoice, effortRank, modelChoice, startingModel } from '../../shared/cli-defaults.js';
import { ClaudeManagedAdapter, claudeCatalog } from '../agents/managed/claude.js';
import { CodexManagedAdapter } from '../agents/managed/codex.js';
import { AntigravityManagedAdapter } from '../agents/managed/antigravity.js';
import { NEBULA_DENY, type AntigravityPaths } from '../agents/managed/antigravity-settings.js';
import { grokArgs, parseGrokModels } from '../agents/managed/grok.js';
import { LocalManagedAdapter } from '../agents/managed/local.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, ManagedConfig, RuntimeModel } from '../../shared/unified.js';
import type { RuntimeKey } from '../../shared/runtimes.js';
import { spendBeyond } from '../orchestration/spend-cap.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { startStandIn, STANDIN_MODEL } from './local-standin.js';
import { AGY_HELP } from './fixtures/cli-help.js';
import { submitLikeARuntime, testApp, tmpDir, waitFor } from './helpers.js';

/**
 * The owner's own CLI defaults (2026-11-13; the owner: "your recommendations are fine"): a new agent starts on the model his
 * own CLI would use, "no effort" is his CLI's default effort, and a turn through the app never costs more than the same
 * turn in the CLI. Only fixture files are read here (never his real settings), and every runtime is a stand-in.
 */

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

/** Stand-in settings files for each CLI; `undefined` leaves a file out. */
function sources(dir: string, files: { claude?: unknown; codex?: string; grok?: string; agy?: unknown }): CliDefaultSources {
  const out = { claude: path.join(dir, 'claude', 'settings.json'), codex: path.join(dir, 'codex', 'config.toml'), grok: path.join(dir, 'grok', 'config.toml'), antigravity: path.join(dir, 'gemini', 'settings.json') };
  const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  if (files.claude !== undefined) put(out.claude, typeof files.claude === 'string' ? files.claude : JSON.stringify(files.claude));
  if (files.codex !== undefined) put(out.codex, files.codex);
  if (files.grok !== undefined) put(out.grok, files.grok);
  if (files.agy !== undefined) put(out.antigravity, typeof files.agy === 'string' ? files.agy : JSON.stringify(files.agy));
  return out;
}

/** What `supportedModels()` lists, as Claude Code answers it: aliases resolved to named models. */
const CLAUDE_ROWS = claudeCatalog([
  { value: 'default', resolvedModel: 'claude-fixture-sonnet', displayName: 'Default (recommended)', description: '', supportedEffortLevels: ['low', 'medium', 'high'] },
  { value: 'opus', resolvedModel: 'claude-fixture-opus', displayName: 'Opus', description: '', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'sonnet', resolvedModel: 'claude-fixture-sonnet', displayName: 'Sonnet', description: '', supportedEffortLevels: ['low', 'medium', 'high'] },
  { value: 'haiku', resolvedModel: 'claude-fixture-haiku', displayName: 'Haiku', description: '' },
] as never);
/** His Claude Code settings as /model and /effort write them, with keys of other kinds beside them. */
const CLAUDE_SETTINGS = { model: 'opus', effortLevel: 'medium', modelSettings: { 'claude-fixture-opus': { effortLevel: 'xhigh', maxEffortLevel: 'max' } }, env: { ANTHROPIC_AUTH_TOKEN: 'sk-never-read-1234' }, permissions: { allow: ['Bash(git:*)'] }, apiKeyHelper: 'echo sk-never-read-5678' };

describe('reading the owner\'s CLI defaults: those keys only, from fixture files', () => {
  it('Claude Code: model, effortLevel and modelSettings.<model>.effortLevel; nothing else of the file comes back, whatever it holds', () => {
    const dir = tmpDir('aos-defaults-read-');
    const got = claudeSettingsDefaults(sources(dir, { claude: CLAUDE_SETTINGS }).claude);
    expect(got).toEqual({ model: 'opus', effort: 'medium', efforts: { 'claude-fixture-opus': 'xhigh' } });
    expect(JSON.stringify(got)).not.toMatch(/sk-never-read|Bash|apiKeyHelper|maxEffortLevel/);
    // a missing, malformed, non-object or oversized file is "none"; a value of the wrong shape is left out
    expect(claudeSettingsDefaults(path.join(dir, 'nothing.json'))).toEqual({});
    expect(claudeSettingsDefaults(sources(tmpDir('aos-defaults-bad-'), { claude: '{ "model": "opus", ' }).claude)).toEqual({});
    expect(claudeSettingsDefaults(sources(tmpDir('aos-defaults-arr-'), { claude: '["opus"]' }).claude)).toEqual({});
    expect(claudeSettingsDefaults(sources(tmpDir('aos-defaults-big-'), { claude: JSON.stringify({ model: 'opus', pad: 'x'.repeat(1 << 20) }) }).claude)).toEqual({});
    expect(claudeSettingsDefaults(sources(tmpDir('aos-defaults-odd-'), { claude: { model: 42, effortLevel: 'very high!', modelSettings: { 'not a model!': { effortLevel: 'low' } } } }).claude)).toEqual({});
    // a byte-order mark is read past
    expect(claudeSettingsDefaults(sources(tmpDir('aos-defaults-bom-'), { claude: `\ufeff${JSON.stringify({ model: 'sonnet' })}` }).claude)).toEqual({ model: 'sonnet' });
  });

  it('Codex: the top-level model and model_reasoning_effort only (a profile\'s are not his default)', () => {
    const dir = tmpDir('aos-defaults-codex-');
    expect(codexConfigDefaults(sources(dir, { codex: 'model = "gpt-fixture-mini"\nmodel_reasoning_effort = "low"\napproval_policy = "never"\n[profiles.fast]\nmodel = "gpt-other"\nmodel_reasoning_effort = "high"\n' }).codex)).toEqual({ model: 'gpt-fixture-mini', effort: 'low' });
    expect(codexConfigDefaults(sources(tmpDir('aos-defaults-codex2-'), { codex: '[profiles.fast]\nmodel = "gpt-other"\n' }).codex)).toEqual({});
  });

  it('Grok: [models] default and default_reasoning_effort only (its configuration guide); a model\'s own table and its key never', () => {
    const dir = tmpDir('aos-defaults-grok-');
    const got = grokConfigDefaults(sources(dir, { grok: '[cli]\nauto_update = true\ndefault = "not-this"\n\n[models]\ndefault = "grok-code-fast-1"   # new sessions\ndefault_reasoning_effort = "high"\n\n[model.grok-code-fast-1]\napi_key = "xai-never-read"\n' }).grok);
    expect(got).toEqual({ model: 'grok-code-fast-1', effort: 'high' });
    expect(JSON.stringify(got)).not.toContain('xai-never-read');
    expect(grokConfigDefaults(sources(tmpDir('aos-defaults-grok2-'), { grok: '[cli]\ndefault = "x"\n' }).grok)).toEqual({});
  });

  it('agy: its settings.json model only (the file Nebula\'s rules are read from)', () => {
    expect(agySettingsDefaults(sources(tmpDir('aos-defaults-agy-'), { agy: { colorScheme: 'dark', model: 'gemini-fixture-flash', permissions: { deny: [...NEBULA_DENY] }, trustedWorkspaces: ['C:\\x'] } }).antigravity)).toEqual({ model: 'gemini-fixture-flash' });
  });

  it('no sources, no reading: a service built without them (every test that builds one directly) reads nothing', () => {
    expect(ownerDefaults('claude', {})).toEqual({});
    expect(ownerDefaults('local', sources(tmpDir('aos-defaults-local-'), { claude: CLAUDE_SETTINGS }))).toEqual({});
  });
});

describe('matching his defaults to what the runtime lists', () => {
  it('Claude: an alias he wrote finds its row; a per-model effort keys its row; the account\'s own "default" is an alias too', () => {
    expect(CLAUDE_ROWS.map(r => [r.id, r.aliases])).toEqual([['claude-fixture-sonnet', ['default', 'sonnet']], ['claude-fixture-opus', ['opus']], ['claude-fixture-haiku', ['haiku']]]);
    expect(resolveCliDefaults('claude', claudeSettingsDefaults(sources(tmpDir('aos-defaults-m-'), { claude: CLAUDE_SETTINGS }).claude), CLAUDE_ROWS)).toEqual({ cli: 'Claude Code', model: 'claude-fixture-opus', effort: 'medium', efforts: { 'claude-fixture-opus': 'xhigh' } });
    // his effort for a model: the per-model one first, by id or alias, else the one for every model
    const raw = { model: 'opus', effort: 'medium', efforts: { 'claude-fixture-opus': 'xhigh' } };
    expect(ownerEffortFor(raw, 'claude-fixture-opus', CLAUDE_ROWS)).toBe('xhigh');
    expect(ownerEffortFor(raw, 'opus', CLAUDE_ROWS)).toBe('xhigh');
    expect(ownerEffortFor(raw, 'claude-fixture-opus[1m]')).toBe('xhigh');
    expect(ownerEffortFor(raw, 'claude-fixture-sonnet', CLAUDE_ROWS)).toBe('medium');
    // a model the runtime does not list is not chosen; nothing is invented
    expect(resolveCliDefaults('claude', { model: 'claude-gone' }, CLAUDE_ROWS)).toEqual({ cli: 'Claude Code' });
    expect(resolveCliDefaults('local', { model: 'x' }, [])).toBeUndefined();
  });

  it('Grok and Cursor: the row their own list marks (Grok "(default)", Cursor "(current)" before "(default)") when no setting names one', () => {
    const grok = parseGrokModels('Available models\n\n  grok-4.6 - Grok 4.6 (default)\n  grok-code-fast-1 - Grok Code Fast\n');
    expect(grok.map(r => [r.id, r.label, r.cliDefault ?? false])).toEqual([['grok-4.6', 'Grok 4.6', true], ['grok-code-fast-1', 'Grok Code Fast', false]]);
    expect(resolveCliDefaults('grok', {}, grok)?.model).toBe('grok-4.6');
    // his config.toml's [models] default wins over the mark
    expect(resolveCliDefaults('grok', { model: 'grok-code-fast-1', effort: 'high' }, grok)).toEqual({ cli: 'Grok', model: 'grok-code-fast-1', effort: 'high' });
  });

  it('the form: a shared file\'s suggestion, then his default, then the first row; the row and "no effort" say whose they are', () => {
    const catalog = { models: CLAUDE_ROWS, defaults: { cli: 'Claude Code', model: 'claude-fixture-opus', effort: 'medium', efforts: { 'claude-fixture-opus': 'xhigh' } } };
    expect(startingModel(catalog)).toBe('claude-fixture-opus');
    expect(startingModel(catalog, { prefer: 'claude-fixture-haiku' })).toBe('claude-fixture-haiku');
    expect(startingModel(catalog, { prefer: 'not-listed' })).toBe('claude-fixture-opus');
    expect(startingModel({ models: CLAUDE_ROWS })).toBe('claude-fixture-sonnet');
    expect(startingModel(catalog, { offered: CLAUDE_ROWS.filter(r => r.id !== 'claude-fixture-opus') })).toBe('claude-fixture-sonnet');
    expect(modelChoice(catalog, CLAUDE_ROWS[1]!)).toBe('Opus · your Claude Code default');
    // the account's default row says whose default it is beside his own; with no default of his it reads as before
    expect(modelChoice(catalog, CLAUDE_ROWS[0]!)).toBe('Sonnet (account default)');
    expect(modelChoice({ models: CLAUDE_ROWS }, CLAUDE_ROWS[0]!)).toBe('Sonnet (default)');
    expect(modelChoice({ ...catalog, defaults: { ...catalog.defaults, model: CLAUDE_ROWS[0]!.id } }, CLAUDE_ROWS[0]!)).toBe('Sonnet · your Claude Code default');
    expect(defaultEffortChoice('claude', catalog, 'claude-fixture-opus')).toBe('Your Claude Code default (xhigh)');
    expect(defaultEffortChoice('claude', catalog, 'claude-fixture-sonnet')).toBe('Your Claude Code default (medium)');
    // a model that does not take his effort runs at Claude Code's own default for it, said so
    expect(defaultEffortChoice('claude', catalog, 'claude-fixture-haiku')).toBe('Claude Code’s own default');
    expect(defaultEffortChoice('local', { models: [] }, 'strata:x')).toBe('AI tool’s default');
    expect(cliEffortFor(undefined, 'x')).toBeUndefined();
  });
});

// ------------------------------------------------------------------ every runtime, through the service

/** A runtime that lists the rows given and records the spec each turn is started with. */
class Recording implements RuntimeAdapter {
  id: string; received: RuntimeSpec[] = [];
  constructor(readonly provider: Backend, readonly rows: RuntimeModel[]) { this.id = `defaults-${provider}`; }
  models = async () => this.rows;
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    queueMicrotask(() => {
      sink.binding(spec.nativeId ?? `native-${this.provider}-${spec.osId}`, { requested: spec.config.policy, version: 'defaults-test/1', runtime: {}, enforcement: ['stand-in only'], limitations: ['not a real provider'], observedAt: new Date().toISOString(), verified: 'fixture-tested' });
      void submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => sink.acknowledged(`turn-${spec.actionId}`)).then((ok) => { if (ok) setTimeout(() => { sink.event({ kind: 'text', text: 'done', nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); }, 5); });
    });
    return { generation: spec.generation ?? randomUUID(), done, cleanupCause: () => 'cooperative' as const, interrupt: async () => { finish({ state: 'interrupted' }); return 'stand-in'; }, close: async () => { finish({ state: 'unknown' }); } };
  }
}

const PER_RUNTIME: Record<RuntimeKey, { provider: Backend; rows: RuntimeModel[]; files: Parameters<typeof sources>[1]; offered?: (m: RuntimeModel) => boolean; selected?: string; starts: string; effortWords: string; turnEffort?: string }> = {
  claude: { provider: 'claude', rows: CLAUDE_ROWS, files: { claude: CLAUDE_SETTINGS }, starts: 'claude-fixture-opus', effortWords: 'Your Claude Code default (xhigh)', turnEffort: 'xhigh' },
  codex: { provider: 'codex', rows: [{ id: 'gpt-fixture', label: 'GPT fixture', efforts: ['low', 'medium', 'high', 'xhigh'], images: true }, { id: 'gpt-fixture-mini', label: 'GPT fixture mini', efforts: ['low', 'medium'], images: true }], files: { codex: 'model = "gpt-fixture-mini"\nmodel_reasoning_effort = "low"\n' }, starts: 'gpt-fixture-mini', effortWords: 'Your Codex default (low)' },
  antigravity: { provider: 'antigravity', rows: [{ id: 'gemini-fixture-high', label: 'Gemini Fixture (High)', efforts: ['low', 'medium', 'high'], images: false }, { id: 'gemini-fixture-flash', label: 'Gemini Fixture Flash', efforts: ['low', 'medium', 'high'], images: false }], files: { agy: { model: 'gemini-fixture-flash' } }, starts: 'gemini-fixture-flash', effortWords: 'agy’s own default' },
  grok: { provider: 'grok', rows: parseGrokModels('Available models\n\n  grok-4.6 - Grok 4.6 (default)\n  grok-code-fast-1 - Grok Code Fast\n'), files: { grok: '[models]\ndefault_reasoning_effort = "medium"\n' }, starts: 'grok-4.6', effortWords: 'Your Grok default (medium)' },
  opencode: { provider: 'opencode', rows: [], files: {}, starts: '', selected: 'lattice-local-fixture/model', effortWords: 'AI tool’s default' },
  'local-strata': { provider: 'local', rows: [{ id: `strata:${STANDIN_MODEL}`, label: 'Strata', efforts: ['low', 'medium', 'high'], images: false }, { id: 'hermes:default', label: 'Hermes · your Hermes default model', efforts: [], images: false }], files: {}, offered: (m) => m.id.startsWith('strata:'), starts: `strata:${STANDIN_MODEL}`, effortWords: 'AI tool’s default' },
  'local-hermes': { provider: 'local', rows: [{ id: `strata:${STANDIN_MODEL}`, label: 'Strata', efforts: ['low', 'medium', 'high'], images: false }, { id: 'hermes:default', label: 'Hermes · your Hermes default model', efforts: [], images: false }], files: {}, offered: (m) => m.id.startsWith('hermes:'), starts: 'hermes:default', effortWords: 'AI tool’s default' },
};
const ACCESS: Record<RuntimeKey, Partial<ManagedConfig>> = { claude: { access: 'restricted' }, codex: { access: 'standard' }, antigravity: { access: 'restricted' }, grok: { access: 'standard' }, cursor: { access: 'standard' }, opencode: { access: 'standard', network: 'on', localEndpoint: 'fixture' }, 'local-strata': { access: 'restricted' }, 'local-hermes': { access: 'standard', localRuntime: 'hermes', network: 'on' } };

/** The service the app builds (app.ts), its stand-in CLI settings files written where it reads them, and stand-in runtimes. */
function serviceWith(files: Parameters<typeof sources>[1]) {
  const h = testApp(); void h.ctx.rooms.stop();
  h.ctx.config.local = { ...(h.ctx.config.local ?? {}), endpoints: [{ id: 'fixture', label: 'Fixture Cockpit', baseUrl: 'http://127.0.0.1:9/v1', healthPath: '/v1/models', startTimeoutSec: 30 }] } as NonNullable<typeof h.ctx.config.local>;
  sources(path.join(h.config.dataDir, 'stand-in-tools'), files);
  const managed = h.ctx.agents.managed!;
  const adapters = Object.fromEntries(Object.entries(PER_RUNTIME).filter(([k]) => k !== 'local-hermes').map(([, r]) => [r.provider, new Recording(r.provider, r.rows)])) as Record<Backend, Recording>;
  const deps = (managed as unknown as { deps: Record<string, unknown> }).deps;
  deps.adapters = adapters; deps.checkWriter = async () => undefined; deps.inspectProcess = async () => ({ state: 'gone' });
  cleanup.push(() => managed.shutdown());
  return { h, managed, adapters };
}
const settle = (managed: ManagedSessions, id: string, actionId: string) => waitFor(() => { const a = managed.snapshot(id).actions.find(x => x.id === actionId); return a && (a.terminalResult || ['failed', 'cancelled'].includes(a.delivery)) ? true : undefined; }, 20_000);

describe('every runtime: what a new agent starts with, and what a turn with no effort chosen is given', () => {
  for (const [key, r] of Object.entries(PER_RUNTIME) as Array<[RuntimeKey, (typeof PER_RUNTIME)[RuntimeKey]]>) {
    it(`${key}: starts on ${r.starts}; "no effort" reads "${r.effortWords}"; its turn is given ${r.turnEffort ? `his ${r.turnEffort}` : 'no effort (its CLI reads its own default)'}`, async () => {
      const { managed, adapters } = serviceWith(r.files);
      const catalog = await managed.catalog(r.provider);
      const model = startingModel(catalog, r.offered ? { offered: catalog.models.filter(r.offered) } : {});
      expect(model).toBe(r.starts);
      expect(defaultEffortChoice(r.provider, catalog, model)).toBe(r.effortWords);
      const s = managed.create({ idempotencyKey: randomUUID(), provider: r.provider, title: `${key} with his defaults`, config: { model: r.selected ?? model, policy: 'review', trustRuntime: true, ...ACCESS[key] } as ManagedConfig });
      const sent = await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Read the README.' });
      await settle(managed, s.id, sent.id);
      const spec = adapters[r.provider].received.at(-1)!;
      expect(spec.config.model).toBe(r.selected ?? r.starts);
      expect(spec.config.effort).toBeUndefined();
      expect(spec.defaultEffort).toBe(r.turnEffort);
      // an effort the agent chose is never replaced
      if (key === 'claude') {
        const chosen = managed.create({ idempotencyKey: randomUUID(), provider: 'claude', title: 'chose low', config: { model, effort: 'low', policy: 'review', trustRuntime: true, access: 'restricted' } });
        const again = await managed.send(chosen.id, { idempotencyKey: randomUUID(), text: 'Read it again.' });
        await settle(managed, chosen.id, again.id);
        expect(adapters.claude.received.at(-1)).toMatchObject({ config: { effort: 'low' } });
        expect(adapters.claude.received.at(-1)!.defaultEffort).toBeUndefined();
      }
    }, 40_000);
  }

  it('Claude: his per-model effort, else the one for every model, only where the model takes it', async () => {
    const { managed } = serviceWith({ claude: CLAUDE_SETTINGS });
    // before the catalog is read the turn is still given his effort: Claude Code applies it only where the model takes it
    expect(managed.turnDefaultEffort('claude', { model: 'claude-fixture-haiku' })).toBe('medium');
    await managed.catalog('claude');
    expect(managed.turnDefaultEffort('claude', { model: 'claude-fixture-opus' })).toBe('xhigh');
    expect(managed.turnDefaultEffort('claude', { model: 'opus' })).toBe('xhigh');
    expect(managed.turnDefaultEffort('claude', { model: 'claude-fixture-sonnet' })).toBe('medium');
    expect(managed.turnDefaultEffort('claude', { model: 'claude-fixture-haiku' })).toBeUndefined();
    expect(managed.turnDefaultEffort('claude', { model: 'claude-fixture-opus', effort: 'low' })).toBeUndefined();
    expect(managed.turnDefaultEffort('codex', { model: 'gpt-fixture' })).toBeUndefined();
    // none set: nothing, as before
    const bare = serviceWith({});
    expect(bare.managed.turnDefaultEffort('claude', { model: 'claude-fixture-opus' })).toBeUndefined();
  });
});

// ------------------------------------------------------------------ every runtime's adapter, with effort unset and set

const calls = (root: string) => fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const autoSink = (): RuntimeSink => ({ binding: () => undefined, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined, request: (r) => { void r.respond(r.kind === 'input' ? { decision: 'answer', answers: { q: ['one'] } } : { decision: r.decisions.includes('allow-turn') ? 'allow-turn' : 'deny' }); } });

describe('each adapter passes no effort of its own choosing: only the agent\'s, or (Claude) his', () => {
  it('Claude: no effort chosen gives Claude Code his effortLevel as its own setting; a chosen one goes as --effort, alone', async () => {
    const run = async (config: Partial<ManagedConfig>, defaultEffort?: string) => {
      const root = tmpDir('aos-defaults-claude-'), home = path.join(root, 'home'); fs.mkdirSync(home);
      const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), AOS_FIXTURE_ROOT: root };
      const adapter = new ClaudeManagedAdapter({ path: process.execPath, prefixArgs: [runtimeFixture(root, 'claude')], needsShell: false }, env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' });
      const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, ...config }, ...(defaultEffort ? { defaultEffort } : {}) }, autoSink());
      const result = await handle.done; await handle.close();
      const argv: string[] = calls(root).find(c => c.fixture === 'argv').args;
      const at = argv.indexOf('--settings'), raw = at >= 0 ? argv[at + 1]! : undefined;
      const settings = raw === undefined ? undefined : JSON.parse(raw.trim().startsWith('{') ? raw : fs.readFileSync(raw, 'utf8'));
      return { result, argv, settings };
    };
    // his medium, which the fixture model does not list: given as his setting, so Claude Code decides as his CLI would, and
    // the turn is not refused for it
    const mine = await run({}, 'medium');
    expect(mine.result, JSON.stringify(mine.result)).toMatchObject({ state: 'finished' });
    expect(mine.argv).not.toContain('--effort');
    expect(mine.settings).toMatchObject({ effortLevel: 'medium' });
    const chosen = await run({ effort: 'high' }, 'medium');
    expect(chosen.result, JSON.stringify(chosen.result)).toMatchObject({ state: 'finished' });
    expect(chosen.argv[chosen.argv.indexOf('--effort') + 1]).toBe('high');
    expect(chosen.settings?.effortLevel).toBeUndefined();
    const none = await run({});
    expect(none.argv).not.toContain('--effort');
    expect(none.settings?.effortLevel).toBeUndefined();
  }, 60_000);

  it('Codex: turn/start carries no effort unless the agent chose one, so Codex runs at his model_reasoning_effort', async () => {
    const run = async (config: Partial<ManagedConfig>) => {
      const root = tmpDir('aos-defaults-codex-run-'), home = path.join(root, 'home'); fs.mkdirSync(home);
      const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root };
      const adapter = new CodexManagedAdapter({ path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex')], needsShell: false }, env, { account: 'chatgpt', modelProvider: 'openai' });
      const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true, ...config } }, autoSink());
      const result = await handle.done; await handle.close();
      return { result, start: calls(root).find(m => m.method === 'turn/start')?.params };
    };
    const unset = await run({});
    expect(unset.result, JSON.stringify(unset.result)).toMatchObject({ state: 'finished' });
    expect(unset.start).toBeDefined();
    expect(unset.start).not.toHaveProperty('effort');
    expect((await run({ effort: 'high' })).start).toMatchObject({ effort: 'high' });
  }, 60_000);

  it('agy: no --effort unless chosen (it picks the model\'s own level, or the variant his saved model names)', async () => {
    const root = tmpDir('aos-defaults-agy-run-'), work = path.join(root, 'work'); fs.mkdirSync(work);
    const home = path.join(root, 'home'), paths: AntigravityPaths = { settings: path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), customization: path.join(home, '.gemini', 'config') };
    fs.mkdirSync(path.dirname(paths.settings), { recursive: true }); fs.mkdirSync(paths.customization, { recursive: true });
    fs.writeFileSync(paths.settings, JSON.stringify({ model: 'gemini-fixture-high', permissions: { deny: [...NEBULA_DENY] } }));
    expect(agySettingsDefaults(paths.settings)).toEqual({ model: 'gemini-fixture-high' });
    const script = path.join(root, 'agy-stand-in.cjs');
    fs.writeFileSync(script, `
const fs = require('fs'), path = require('path');
const root = process.env.AOS_FIXTURE_ROOT, args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('1.5.3\\n'); process.exit(0); }
if (args[0] === '--help') { process.stderr.write(${JSON.stringify(AGY_HELP)} + '\\n'); process.exit(0); }
fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify({ args }) + '\\n');
const id = 'c0ffee00-1111-4222-8333-444455556666', out = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
out({ event: 'init', conversation_id: id, init: { cwd: process.cwd(), tools: ['view_file'], permission_mode: 'request-review' } });
let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => { if (!input) return; out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'done', usage: { input_tokens: 3, output_tokens: 2 } } }); });
`);
    const adapter = new AntigravityManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, paths, { ...process.env, AOS_FIXTURE_ROOT: root });
    const turn = async (config: Partial<ManagedConfig>) => { const h = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: work, text: 'Review it.', config: { model: 'gemini-fixture-high', policy: 'review', access: 'restricted', trustRuntime: true, ...config } }, autoSink()); try { expect(await h.done).toMatchObject({ state: 'finished' }); } finally { await h.close(); } return calls(root).filter(c => c.args).at(-1)!.args as string[]; };
    const unset = await turn({});
    expect(unset).toContain('--model=gemini-fixture-high');
    expect(unset.some(a => a.startsWith('--effort'))).toBe(false);
    expect(await turn({ effort: 'high' })).toContain('--effort=high');
  }, 60_000);

  it('Grok: no --reasoning-effort unless chosen, so Grok reads its own [models] default_reasoning_effort', () => {
    const unset = grokArgs({ config: { model: 'grok-4.6', policy: 'review', trustRuntime: true } }, 'C:\\Users\\x');
    expect(unset).toEqual(expect.arrayContaining(['--model', 'grok-4.6']));
    expect(unset).not.toContain('--reasoning-effort');
    const chosen = grokArgs({ config: { model: 'grok-4.6', effort: 'high', policy: 'review', trustRuntime: true } }, 'C:\\Users\\x');
    expect(chosen[chosen.indexOf('--reasoning-effort') + 1]).toBe('high');
  });


  it('Local · Strata: the model server is sent no effort unless chosen', async () => {
    const standin = await startStandIn({ context: 65_536 });
    const h = testApp(); void h.ctx.rooms.stop();
    const local = new LocalManagedAdapter({ url: standin.url, keyEnv: 'AOS_TEST_NO_KEY', dataDir: h.config.dataDir });
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { local }, mcpSources: { claude: path.join(h.root, 'no-claude.json'), codex: path.join(h.root, 'no-codex.toml'), antigravity: path.join(h.root, 'no-gemini.json') }, checkWriter: async () => undefined, inspectProcess: async () => ({ state: 'gone' }) });
    h.ctx.agents.managed = managed;
    cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); await standin.close(); });
    const chats = () => standin.requests.filter(r => r.path === '/v1/chat/completions');
    for (const effort of [undefined, 'high']) {
      const s = managed.create({ idempotencyKey: randomUUID(), provider: 'local', title: 'Strata', config: { model: `strata:${STANDIN_MODEL}`, policy: 'review', access: 'restricted', trustRuntime: true, ...(effort ? { effort } : {}) } });
      const sent = await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Say hello.' });
      await settle(managed, s.id, sent.id);
      const body = chats().at(-1)!.body;
      // Strata's request names it reasoning_effort (local-client.ts)
      if (effort) expect(body.reasoning_effort).toBe(effort); else { expect(body).not.toHaveProperty('reasoning_effort'); expect(body).not.toHaveProperty('effort'); }
    }
  }, 60_000);

  it('Local · Hermes: no effort is ever passed (Hermes lists none; it starts on "your Hermes default")', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'agents', 'managed', 'hermes.ts'), 'utf8');
    expect(source).not.toMatch(/config\.effort|defaultEffort/);
    expect(PER_RUNTIME['local-hermes'].rows.find(m => m.id === 'hermes:default')!.efforts).toEqual([]);
  });
});

// ------------------------------------------------------------------ the Orchestrator's spending cap

describe('what an Orchestrator may spend on a teammate', () => {
  const cap = { models: [{ provider: 'claude' as Backend, model: 'claude-fixture-sonnet' }, { provider: 'codex' as Backend, model: 'gpt-fixture' }, { provider: 'claude' as Backend, model: 'claude-fixture-opus' }], ownEffort: 'high', defaultEffort: 'medium' };
  it('its own model, a teammate\'s or his default; an effort no higher than its own or his default; anything else named for him', () => {
    expect(spendBeyond(cap, 'claude', { model: 'claude-fixture-sonnet' })).toEqual([]);
    expect(spendBeyond(cap, 'claude', { model: 'claude-fixture-opus', effort: 'high' })).toEqual([]);
    expect(spendBeyond(cap, 'codex', { model: 'gpt-fixture', effort: 'low' })).toEqual([]);
    // no effort is his default, always within; a lower one too
    expect(spendBeyond(cap, 'claude', { model: 'claude-fixture-opus' })).toEqual([]);
    expect(spendBeyond(cap, 'claude', { effort: 'minimal' })).toEqual([]);
    // a model id is the runtime's own: Claude's sonnet is not a Codex model
    expect(spendBeyond(cap, 'codex', { model: 'claude-fixture-sonnet' })).toEqual(['model claude-fixture-sonnet (an Orchestrator may give its own model, a teammate\'s or your default: here gpt-fixture)']);
    expect(spendBeyond(cap, 'claude', { model: 'claude-fixture-ultra', effort: 'max' })).toEqual([
      'model claude-fixture-ultra (an Orchestrator may give its own model, a teammate\'s or your default: here claude-fixture-sonnet, claude-fixture-opus)',
      'max reasoning (above the Orchestrator\'s own (high) and your default (medium))',
    ]);
    expect(spendBeyond(cap, 'codex', { effort: 'ultra' })).toEqual(['ultra reasoning (its place beside the Orchestrator\'s own (high) and your default (medium) is not known)']);
    // what the agent already has stays the owner's
    expect(spendBeyond(cap, 'claude', { model: 'claude-fixture-ultra', effort: 'max' }, { model: 'claude-fixture-ultra', effort: 'max' })).toEqual([]);
    // an Orchestrator with no known effort (an external one) may give his default and below, nothing above
    expect(spendBeyond({ models: [], defaultEffort: 'medium' }, 'claude', { effort: 'low' })).toEqual([]);
    expect(spendBeyond({ models: [] }, 'claude', { effort: 'low' })).toEqual(['low reasoning (above any level the Orchestrator is known to run at)']);
    expect(effortRank('XHigh')).toBe(5);
  });
});
