import { describe, expect, it } from 'vitest';
import { openCodeDiscoveryArgs, runtimeDeclarations, runtimeDeclaration, versionVerdict } from '../agents/managed/runtime-contract.js';
import { grokArgs } from '../agents/managed/grok.js';
import { CAPABILITY_KEYS, compareReleases } from '../../shared/runtime-contract.js';
import { RUNTIME_KEYS } from '../../shared/runtimes.js';

/** The runtime-adapter contract (upgrade plan 3.1, 2026-11-10): one declaration per runtime, nothing run. */
describe('the runtime declarations', () => {
  const all = runtimeDeclarations();

  it('declares every runtime once, in System › Runtimes order, with every capability and a sign-in story', () => {
    expect(all.map((d) => d.key)).toEqual([...RUNTIME_KEYS]);
    for (const d of all) {
      expect(Object.keys(d.capabilities).sort()).toEqual([...CAPABILITY_KEYS].sort());
      for (const c of Object.values(d.capabilities)) expect(['yes', 'no', 'partly', 'unknown']).toContain(c.state);
      // partly always says what is missing
      for (const c of Object.values(d.capabilities)) if (c.state === 'partly') expect(c.detail).toBeTruthy();
      expect(d.signIn.how).toBeTruthy();
      expect(d.accepts).toBeTruthy();
      // a probe or the reason there is none, never both and never neither
      expect(!!d.signIn.probe !== !!d.signIn.noProbe).toBe(true);
    }
  });

  it('keeps both OpenCode discovery commands off the shared background service', () => {
    expect(openCodeDiscoveryArgs('accounts')).toEqual(['auth', 'list', '--format', 'json', '--standalone']);
    expect(openCodeDiscoveryArgs('models')).toEqual(['models', '--standalone']);
    expect(runtimeDeclaration('opencode').signIn.probe?.args).toEqual(openCodeDiscoveryArgs('accounts'));
  });

  it('names each vendor’s own sign-in command, and a probe only where the tool can be asked safely', () => {
    const cmd = Object.fromEntries(all.map((d) => [d.key, d.signIn.command]));
    expect(cmd).toEqual({ claude: 'claude auth login', codex: 'codex login', grok: 'grok login', antigravity: 'agy acp --login', opencode: undefined, 'local-strata': undefined, 'local-hermes': 'hermes model' });
    const probes = Object.fromEntries(all.filter((d) => d.signIn.probe).map((d) => [d.key, d.signIn.probe!.args.join(' ')]));
    expect(probes).toEqual({ claude: 'auth status --json', codex: 'login status', opencode: 'auth list --format json --standalone' });
    for (const d of all) {
      const args = d.signIn.probe?.args.join(' ') ?? '';
      // a probe only reads: never a sign-in, a sign-out, a token or a secret on stdin
      expect(args).not.toMatch(/\blogin\b(?! status)|logout|setup-token|with-api-key|with-access-token|--reauth/);
    }
  });

  it('lets the code win where it and the research disagree, and says so', () => {
    const grok = runtimeDeclaration('grok');
    // grokArgs denies MCP tools and passes no --add-dir
    const args = grokArgs({ config: { model: 'm', policy: 'review', trustRuntime: true } }).join(' ');
    expect(args).toContain('MCPTool(*)');
    expect(args).not.toContain('--add-dir');
    // without the tool bridge its MCP tools are denied (above); with it, Agentic OS's own tools reach it (package 3.3)
    expect(grok.capabilities.tools.detail).toMatch(/Lattice Aspect’s own tools through the tool bridge \(its own MCP servers are then not denied by rule\); web search follows its network/);
    expect(grok.capabilities.usage.state).toBe('no');
    expect(grok.notes.join(' ')).toMatch(/Code differs from the research/);
    expect(runtimeDeclaration('antigravity').notes.join(' ')).toMatch(/Code differs from the research/);
    // no interrupt of its own: Stop ends the process
    for (const k of ['antigravity'] as const) expect(runtimeDeclaration(k).capabilities.cancel).toMatchObject({ state: 'partly', detail: expect.stringMatching(/ends its process/) });
    expect(runtimeDeclaration('local-strata').program).toBeUndefined();
    expect(runtimeDeclaration('codex').accepts).toBe('Any release whose app-server offers what the adapter uses: checked against its own schema the first time each Codex runs, never by its version number');
  });
});

describe('version verdicts use the adapters’ own checks', () => {
  it('codex: any release it prints is accepted and none is newer than the app supports (no release is compared since 2026-11-10)', () => {
    for (const printed of ['codex-cli 0.160.0', 'codex-cli 0.167.0', 'codex-cli 0.150.2', 'codex-cli 0.160.0-alpha.1', 'codex-cli 1.0.0']) expect(versionVerdict('codex', printed), printed).toEqual({ accepted: true, newer: false });
    expect(versionVerdict('codex', 'garbage')).toEqual({ accepted: false, newer: false });
  });
  it('grok, agy, cursor-agent, OpenCode, Claude Code and Hermes have no version rule (2026-11-11): any release runs, and its turns check what they use', () => {
    for (const [key, printed] of [['grok', 'grok 1.1.0 (abc) [stable]'], ['antigravity', '1.6.0'], ['antigravity', '1.4.7'], ['cursor', '2026.11.02-abcdef1'], ['opencode', 'opencode 1.2.3'], ['claude', '2.1.322 (Claude Code)'], ['local-hermes', 'Hermes Agent v0.23.0 (2026.9.24)']] as const) expect(versionVerdict(key, printed)).toBeUndefined();
    for (const key of ['grok', 'antigravity'] as const) expect(runtimeDeclaration(key).accepts).toMatch(/^Any release: its help is checked for the options a turn uses, and .* read back each turn/);
    expect(runtimeDeclaration('opencode').accepts).toMatch(/^Any release with the ACP protocol OpenCode identifies at initialize; each turn reads back the selected model and effort before input/);
    expect(runtimeDeclaration('claude').accepts).toMatch(/^Any Claude CLI: managed agents run the Agent SDK’s own build \(\d+\.\d+\.\d+\)/);
    expect(JSON.stringify(runtimeDeclarations().filter(d => d.key !== 'codex'))).not.toMatch(/checked 1\.0\.70|checked 1\.5\.3|2026\.10 build|1\.5\.x|1\.0\.x/);
  });
  it('compares dotted releases numerically', () => {
    expect(compareReleases('0.167.0', '0.160.0')).toBe(1);
    expect(compareReleases('0.160.0', '0.160')).toBe(0);
    expect(compareReleases('2026.10.22-27dcf5f', '2026.11.1', 2)).toBe(-1);
    expect(compareReleases('v1', '1.0')).toBeUndefined();
  });
});
