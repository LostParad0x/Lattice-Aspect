import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { CONNECTION_DEFAULT_WORDS, MCP_RUNTIME_NOTES, connectionWords, mcpRuntimeNote, type ConnectionsReport, type McpGroup } from '@shared/connections';
import { MCP_EVERY } from '@shared/access';
import { HERMES_MCP_READ, HERMES_MCP_UNCONFIRMED, HERMES_OWN_MCP } from '@shared/local-runtimes';
import { CREW_MCP_READ } from '@shared/crew-runtimes';
import { useApp } from '../../store';
import { ConnectionsView, McpServersGroup } from '../ConnectionsPanel';
import { McpServers, configFrom, draftOf, newDraft, stampedFrom } from '../../teams/permissions';
import { AgentAccessView, connectionsLine } from '../../trust/AgentAccessSettings';

/** What each agent may see (upgrade plan 4b.5): the MCP servers in Connections with their users and their reading tools, the
 * plain words beside each kind, the agent's own levels in its draft, and the owner's starting point for new agents. */
const at = new Date(Date.now() - 60_000).toISOString();
const withDefaults = (agentDefaults: unknown) => useApp.setState({ ws: { preferences: { reducedMotion: 'system', ...(agentDefaults ? { agentDefaults } : {}) } } as never });
afterEach(() => { useApp.setState({ ws: undefined as never }); });
/** Text as static markup writes it: an apostrophe, quotes, ampersands and angle brackets escaped. */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

const group: McpGroup = {
  runtimes: [{ runtime: 'grok', label: 'Grok', note: 'Lattice Aspect hands Grok no MCP server.' }],
  servers: [
    { id: 'mcp:claude:github', runtime: 'claude', runtimeLabel: 'Claude', name: 'github', source: 'Claude (~/.claude.json)', transport: 'stdio', endpoint: 'github-mcp.exe', local: true, available: true, reads: ['get_issue', 'search_issues'], readsSetAt: at,
      users: [{ id: 'a1', title: 'Reviewer', level: 'read', every: false, applies: true }, { id: 'a2', title: 'Builder', level: 'act', every: true, applies: true }, { id: 'a3', title: 'Codex open', level: 'act', every: false, applies: true, note: 'A Trusted Codex runs your own Codex setup: every server of yours, whatever is named.' }, { id: 'a4', title: 'Restricted Gemini', level: 'act', every: false, applies: false, note: 'Its filesystem mode is handed no MCP server.' }] },
    { id: 'mcp:codex:docs', runtime: 'codex', runtimeLabel: 'Codex', name: 'docs', source: 'Codex (~/.codex/config.toml)', transport: 'http', endpoint: 'https://mcp.example.com/mcp', local: false, available: true, reads: [], users: [] },
  ],
};

describe('Connections: what a Trusted Grok and Cursor run (review of the every-tool package, 2026-11-12)', () => {
  it('lists, beside each runtime\'s own note, the Trusted rows: their own servers run, and no real turn has confirmed it', () => {
    const html = renderToStaticMarkup(createElement(McpServersGroup, { group: { servers: [], runtimes: MCP_RUNTIME_NOTES }, onMcpReads: () => undefined }));
    for (const runtime of ['grok', 'grok:trusted']) {
      const n = MCP_RUNTIME_NOTES.find((x) => x.runtime === runtime)!;
      expect(html, runtime).toContain(`${n.label}</b>: ${esc(n.note)}`);
    }
    expect(MCP_RUNTIME_NOTES.some((x) => x.runtime.startsWith('cursor'))).toBe(false);
  });
});

describe('Connections: MCP servers and what each kind starts as', () => {
  it('lists each server with who uses it at which level, the tools that only read, and how other runtimes get theirs', () => {
    const html = renderToStaticMarkup(createElement(McpServersGroup, { group, onMcpReads: () => undefined }));
    for (const text of ['<h3>MCP servers</h3>', 'github', 'Claude (~/.claude.json)', 'stdio github-mcp.exe', 'Reads with</dt><dd>get_issue, search_issues', 'Reviewer: Read', 'Builder: Read and act (every server)', 'Codex open: Read and act. A Trusted Codex runs your own Codex setup: every server of yours, whatever is named.', 'Used by 4 agents', esc(CONNECTION_DEFAULT_WORDS.mcp), 'Grok</b>: Lattice Aspect hands Grok no MCP server.', 'Tools that only read'])
      expect(html).toContain(text);
    // a server nobody uses, remote, with no tool marked: said plainly
    for (const text of ['Off for every agent', '(remote: only for agents whose network is On)', 'No tool is marked as reading, so an agent set to Read can’t use any of its tools.', 'No agent. Add it to an agent’s permissions']) expect(html).toContain(text);
    // an agent its level does not apply to is marked, never shown as if it held; a Trusted Codex, which uses every server
    // of its own setup (review of 4b.5), is a user like any other
    expect(html).toMatch(/<li class="sy-warn">Restricted Gemini/);
    expect(html).toMatch(/<li>Codex open/);
  });

  it('lists a Local · Hermes agent as a user of the server it is handed, and says how Hermes gets servers (2026-11-11)', () => {
    const hermesGroup: McpGroup = {
      runtimes: [{ runtime: 'local:hermes', label: 'Local · Hermes', note: mcpRuntimeNote('local:hermes') }],
      servers: [{ ...group.servers[1]!, id: 'mcp:claude:remote', runtime: 'claude', runtimeLabel: 'Claude', name: 'remote', users: [{ id: 'h1', title: 'Hermes reviewer', level: 'act', every: true, applies: false, note: 'Local · Hermes: handed through ACP only when Hermes declares http servers in its answer; its last answer (2026-11-11) did not.' }] }],
    };
    const html = renderToStaticMarkup(createElement(McpServersGroup, { group: hermesGroup }));
    expect(html).toContain('<li class="sy-warn">Hermes reviewer: Read and act (every server). Local · Hermes: handed through ACP only when Hermes declares http servers in its answer; its last answer (2026-11-11) did not.</li>');
    expect(html).toContain('Used by 1 agent');
    expect(html).toContain(`Local · Hermes</b>: ${esc(mcpRuntimeNote('local:hermes'))}`);
  });

  it('says beside each kind what it starts as, and that no agent is handed a feed', () => {
    const report: ConnectionsReport = { at, rows: [], changes: [], skills: [], choices: { projects: [], teams: [], agents: [] }, mcp: group };
    const html = renderToStaticMarkup(createElement(ConnectionsView, { report }));
    expect(html).toContain('<h3>MCP servers</h3>');
    expect(html).toContain(esc(CONNECTION_DEFAULT_WORDS.skill));
    expect(html).toContain(esc(CONNECTION_DEFAULT_WORDS.assistant));
    expect(html).toContain(connectionWords('source', 'off'));
    expect(html).toContain('Only you can change it.');
  });
});

describe('an agent\'s own levels and the owner\'s starting point', () => {
  it('a draft keeps servers held to reading exactly, writes them only when named, and previews contract 7', () => {
    const stored = { model: 'claude-sonnet-5-5', policy: 'workspace' as const, access: 'restricted' as const, mcp: ['github'], mcpRead: ['docs'], accessContract: 7, trustRuntime: true as const };
    const draft = draftOf('claude', stored, true);
    expect(draft).toMatchObject({ mcp: ['github'], mcpRead: ['docs'] });
    expect(configFrom('claude', stored, draft)).toMatchObject({ mcp: ['github'], mcpRead: ['docs'] });
    expect(configFrom('claude', stored, { ...draft, mcpRead: [] })).not.toHaveProperty('mcpRead');
    expect(stampedFrom('claude', stored, draft).accessContract).toBe(7);
    expect(stampedFrom('claude', stored, { ...draft, mcpRead: [] }).accessContract).toBe(4);
    expect(draftOf('claude').mcpRead).toEqual([]);
  });

  it('a new agent starts with every connection off until chosen; with "every connection", every server and Your skills where its runtime takes them', () => {
    withDefaults(undefined);
    expect(newDraft('claude')).toMatchObject({ mcp: [], mcpRead: [], grants: [] });
    withDefaults({ connections: 'all' });
    expect(newDraft('claude')).toMatchObject({ mcp: [MCP_EVERY], mcpRead: [], grants: ['skills'] });
    expect(newDraft('codex')).toMatchObject({ mcp: [MCP_EVERY], grants: ['skills'] });
    // Gemini is handed named servers only in Standard Local; Grok and Cursor (2026-11-20) are handed them in every mode, as
    // Local · Hermes is, never Your skills (a Claude and Codex tool group)
    expect(newDraft('antigravity')).toMatchObject({ access: 'restricted', mcp: [], grants: [] });
    withDefaults({ connections: 'all', access: 'standard', network: 'on' });
    expect(newDraft('antigravity')).toMatchObject({ access: 'standard', mcp: [MCP_EVERY], grants: ['skills'] });
    for (const provider of ['grok'] as const) expect(newDraft(provider), provider).toMatchObject({ mcp: [MCP_EVERY], grants: [] });
    // Local · Strata in Standard Local (2026-11-11): Agentic OS is its MCP client, so it is handed every server too
    expect(newDraft('local')).toMatchObject({ access: 'standard', localRuntime: 'strata', mcp: [MCP_EVERY], grants: [] });
    // a new Local · Hermes agent (2026-11-11) is handed every server with "every connection"; never Your skills
    const hermesSeed = { localRuntime: 'hermes' as const, access: 'standard' as const, network: 'on' as const, model: 'hermes:default' };
    expect(newDraft('local', hermesSeed)).toMatchObject({ access: 'standard', mcp: [MCP_EVERY], grants: [] });
    withDefaults(undefined);
    expect(newDraft('local', hermesSeed)).toMatchObject({ mcp: [], grants: [] });
    withDefaults({ connections: 'all', access: 'standard', network: 'on' });
    // what a form states for a reason is kept, and an existing agent's draft never reads the starting point
    expect(newDraft('claude', { mcp: ['github'] })).toMatchObject({ mcp: ['github'] });
    expect(draftOf('claude', { model: 'm', policy: 'review', trustRuntime: true }, true)).toMatchObject({ mcp: [], grants: [] });
  });

  it('Settings shows the starting point for connections in plain words, off until chosen by default', () => {
    const view = (defaults: object) => renderToStaticMarkup(createElement(AgentAccessView, { status: { schemaVersion: 2, defaults: { actions: ['read', 'search'], areas: 'x' }, grants: [] }, defaults, onWhole: () => undefined, onDefault: () => undefined, onWithdraw: () => undefined, onStart: () => undefined }));
    const off = view({});
    expect(off).toContain('A new agent’s connections');
    expect(off).toMatch(/aria-pressed="true"[^>]*>\s*Off until chosen/);
    expect(off).toContain(connectionsLine({}));
    // a skill is on or off, never read (review of 4b.5)
    expect(connectionsLine({})).toMatch(/In its form you set each MCP server to off, read, or read and act, and turn Your skills on or off/);
    const all = view({ connections: 'all' });
    expect(all).toMatch(/aria-pressed="true"[^>]*>\s*Every connection, read and act/);
    expect(connectionsLine({ connections: 'all' })).toMatch(/every MCP server set up in its AI tool, read and act, including servers you add later.*agents you already have don’t change/);
  });
});

describe('an agent\'s Permissions: its MCP servers', () => {
  // the section itself (the editor around it reads the app's stores, which do not render on the server); the servers its
  // runtime's configuration lists are read after it renders, so only the named ones show here
  const section = (provider: Parameters<typeof draftOf>[0], d: Partial<ReturnType<typeof draftOf>> = {}, flags: { hermes?: boolean; nebula?: boolean } = {}) => {
    const v = { ...draftOf(provider), ...d };
    return renderToStaticMarkup(createElement(McpServers, { provider, value: v.mcp, read: v.mcpRead, access: v.access, network: v.network, approvals: v.approvals, onChange: () => undefined, ...flags }));
  };
  /** The level a server's control shows as chosen. */
  const chosen = (html: string, name: string) => html.match(new RegExp(`aria-label="What it may do through ${name}">(.*?)</div>`))?.[1]?.match(/aria-checked="true"[^>]*>([^<]+)</)?.[1];

  it('offers off, read, or read and act for each server, with what the chosen level means', () => {
    const html = section('claude', { mcp: ['github'], mcpRead: ['docs'] });
    expect(chosen(html, 'github')).toBe('Read and act');
    expect(chosen(html, 'docs')).toBe('Read');
    expect(html).toContain(esc(connectionWords('mcp', 'act')));
    expect(html).toContain('A server at Read only gets the tools you marked as reading in Connections');
    // "every server" names them all, read and act
    expect(section('claude', { mcp: [MCP_EVERY] })).toMatch(/<input type="checkbox" checked=""[^>]*\/> <span><strong>Every server<\/strong>/);
  });

  it('Grok and Cursor (2026-11-20): the servers of your three configurations, read and act or off, Read refused with the reason; a Trusted one\'s own servers said first', () => {
    for (const provider of ['grok'] as const) {
      const html = section(provider);
      expect(html).toContain(esc(mcpRuntimeNote(provider)));
      expect(html).toContain('From your Claude, Codex and Gemini configurations (a name more than one lists: Claude&#x27;s, then Codex&#x27;s, then Gemini&#x27;s)');
      expect(html).toContain(`Off unless named: none of the MCP servers of your Claude, Codex and Gemini configurations is handed to ${provider === 'grok' ? 'Grok' : 'Cursor'} by Lattice Aspect.`);
      expect(html).toContain(esc(`Read is not offered here: ${CREW_MCP_READ[provider]}`));
      expect(html).not.toContain('chosen but not used here');
      const named = section(provider, { network: 'on', mcp: ['github'] });
      expect(chosen(named, 'github')).toBe('Read and act');
      expect(named).toContain(provider === 'grok' ? 'The app gives it to Grok when a reply starts' : 'Lattice Aspect writes it into the plugin folder of the conversation&#x27;s beside its tool bridge (--plugin-dir)');
      expect(named).not.toContain('chosen but not used here');
      expect(section(provider, { mcp: [MCP_EVERY] })).toContain('every server your Claude, Codex and Gemini configurations list, read and act');
    }
    // a Trusted Grok or Cursor runs every server of its own configuration (review of the every-tool package, 2026-11-12):
    // said first, with the runtime's own note, and that no real turn has confirmed it; below Trusted only the note
    for (const provider of ['grok'] as const) {
      const own = section(provider, { access: 'standard', approvals: 'trusted' });
      expect(own).toContain(esc(mcpRuntimeNote(`${provider}:trusted`)));
      expect(own).toContain('No real reply has confirmed yet');
      expect(own).toContain(esc(mcpRuntimeNote(provider)));
      expect(section(provider, { access: 'standard', approvals: 'scoped' })).not.toContain(esc(mcpRuntimeNote(`${provider}:trusted`)));
    }
    // a Trusted Codex runs his own setup: said above its servers, and Read refused with the reason
    const trusted = section('codex', { access: 'standard', approvals: 'trusted', mcpRead: ['docs'] });
    expect(trusted).toContain('A Trusted Codex runs your own Codex setup');
    expect(trusted).toContain('docs is limited to reading, which these settings can&#x27;t do');
    expect(chosen(trusted, 'docs')).toBe('Read');
  });

  it('servers chosen where the mode takes none can be taken off (review of 4b.5: a Gemini form switched to Project Restricted with Every server ticked was stuck)', () => {
    const gemini = section('antigravity', { access: 'restricted', mcp: [MCP_EVERY] });
    expect(gemini).toContain('blocked by its rules (mcp(*)) in Project Restricted');
    expect(gemini).toContain('Every server is chosen but not used here, and the agent cannot be saved with it.');
    expect(gemini).toMatch(/<button type="button" class="ide-link">Take it off<\/button>/);
    // Local · Strata has none in Project Restricted, and says why: a name left there can be taken off
    const strata = section('local', { access: 'restricted', mcp: ['github'] });
    expect(strata).toContain(esc(mcpRuntimeNote('local:strata')));
    expect(strata).toContain('github is chosen but not used here');
    // nothing chosen: no such line
    expect(section('antigravity', { access: 'restricted' })).not.toContain('Take it off');
  });

  it('Local · Hermes (2026-11-11): the servers of your Claude, Codex and Gemini configurations, read and act or off, Read refused with the reason, and its own servers said', () => {
    const hermes = (d: Partial<ReturnType<typeof draftOf>> = {}) => section('local', { access: 'standard', network: 'on', ...d }, { hermes: true });
    /** The button for one level of a server's control. */
    const option = (html: string, name: string, label: string) => html.match(new RegExp(`aria-label="What it may do through ${name}">(.*?)</div>`))?.[1]?.match(new RegExp(`<button[^>]*>${label}</button>`))?.[0] ?? '';
    const empty = hermes();
    expect(empty).toContain(esc(HERMES_OWN_MCP));
    expect(empty).toContain('From your Claude, Codex and Gemini configurations (a name more than one lists: Claude&#x27;s, then Codex&#x27;s, then Gemini&#x27;s)');
    expect(empty).toContain(esc(`Read is not offered here: ${HERMES_MCP_READ}`));
    expect(empty).toContain('Off unless named: none of the MCP servers of your Claude, Codex and Gemini configurations is handed to Hermes by Lattice Aspect.');
    expect(empty).not.toContain('chosen but not used here');
    expect(empty).not.toContain(esc(mcpRuntimeNote('local:hermes')));
    const named = hermes({ mcp: ['github'] });
    expect(chosen(named, 'github')).toBe('Read and act');
    expect(option(named, 'github', 'Read')).toMatch(/disabled=""/);
    expect(option(named, 'github', 'Read')).toContain(`title="${esc(HERMES_MCP_READ)}"`);
    expect(option(named, 'github', 'Off')).not.toMatch(/disabled/);
    expect(named).toContain('The app gives it to Hermes when a reply starts');
    expect(named).toContain(esc(HERMES_MCP_UNCONFIRMED));
    expect(named).toContain(esc(connectionWords('mcp', 'act')));
    // a server held to reading, from a stored agent, is said to be one these settings cannot hold
    const held = hermes({ mcp: ['github'], mcpRead: ['docs'] });
    expect(chosen(held, 'docs')).toBe('Read');
    expect(held).toContain(`docs is limited to reading, which these settings can&#x27;t do: ${esc(HERMES_MCP_READ)}`);
    // every server: the three configurations, read and act
    expect(hermes({ mcp: [MCP_EVERY] })).toContain('every server your Claude, Codex and Gemini configurations list, read and act');
  });
});
