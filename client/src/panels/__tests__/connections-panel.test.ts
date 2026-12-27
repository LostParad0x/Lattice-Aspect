import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { validateManifest, CONNECTION_KIND_COMING, EVERYONE, type ConnectionRow, type ConnectionsReport } from '@shared/connections';
import { ConnectionsView, KeyOnce, SkillLookView } from '../ConnectionsPanel';
import { panelType } from '../registry';

/** Connections (upgrade plan 4b, 2026-11-10): one list grouped by kind; each row's facts in words; empty kinds say what will come. */
const at = new Date(Date.now() - 3 * 60_000).toISOString();
const row = (raw: Record<string, unknown>, extra: Partial<ConnectionRow> = {}): ConnectionRow => ({ id: raw.id as string, manifest: validateManifest({ schema: 1, origin: { type: 'built-in' }, ...raw }).manifest!, on: false, scope: EVERYONE, updatedAt: at, recorded: true, can: { toggle: true, scope: true, remove: false }, ...extra });
const report = (rows: ConnectionRow[], extra: Partial<ConnectionsReport> = {}): ConnectionsReport => ({ at, rows, changes: [], skills: [], choices: { projects: [{ id: 'p1', name: 'Lattice Aspect' }], teams: [{ id: 't1', name: 'Lodestone' }], agents: [] }, ...extra });
const render = (props: Parameters<typeof ConnectionsView>[0]) => renderToStaticMarkup(createElement(ConnectionsView, props));

describe('Connections panel', () => {
  it('is in the Panel Library under System', () => {
    expect(panelType('connections')).toMatchObject({ title: 'Connections', category: 'System', multiplicity: 'directory' });
  });

  it('draws each row with where it came from, what it may do in words, who it is on for and its on/off control', () => {
    const skill = row({ id: 'skill:claude:user:writer', kind: 'skill', name: 'Writer', description: 'Writes release notes.', version: '2.0.0', origin: { type: 'folder', path: 'C:\\skills\\writer' }, may: { reads: 'project', scripts: true, network: false, acts: ['write'] } }, {
      on: true, onSince: at, onBy: 'Robin', scope: { everyone: false, agents: [], teams: ['t1'], projects: ['p1'] },
      skill: { runtime: 'claude', level: 'user', folder: 'C:\\skills\\writer', files: [{ path: 'SKILL.md', bytes: 100, script: false }, { path: 'scripts/run.ps1', bytes: 50, script: true }], moreFiles: 0, bytes: 150, scan: { scripts: ['scripts/run.ps1'], network: ['curl https://example.com'], shell: [] }, firstLines: ['# Writer'] },
    });
    const html = render({ report: report([skill]), onToggle: () => undefined, onScope: () => undefined });
    for (const text of ['Writer', 'Writes release notes.', 'Folder C:\\skills\\writer', '2.0.0', 'Reads the project it works in', 'Runs scripts', 'No network', 'Can write', 'On for project Lattice Aspect, team Lodestone', '3m ago by Robin', 'scripts: scripts/run.ps1', 'mentions the network (1)', 'no mention of shell commands', 'A scan, not a guarantee.', 'Turn off', 'Who it is on for'])
      expect(html).toContain(text);
  });

  it('says an undeclared power was assumed, and shows no control a row cannot use', () => {
    const html = render({ report: report([row({ id: 'source:x', kind: 'source', name: 'Unknown feed' }, { can: { toggle: false, scope: false, remove: false }, note: 'Shown only.' })]), onToggle: () => undefined, onScope: () => undefined });
    expect(html).toContain('May read anything it can reach (not declared, so assumed)');
    expect(html).toContain('Runs scripts (not declared, so assumed)');
    expect(html).toContain('Shown only.');
    expect(html).not.toContain('Turn on');
    expect(html).toContain('Off');
  });

  it('skills: which tools are supported, a Codex skill with install and remove only, Remove only for what the app installed', () => {
    const facts = { level: 'user' as const, files: [{ path: 'SKILL.md', bytes: 10, script: false }], moreFiles: 0, bytes: 10, scan: { scripts: [], network: [], shell: [] }, firstLines: [] };
    const codex = row({ id: 'skill:codex:user:cx', kind: 'skill', name: 'cx', origin: { type: 'folder', path: 'C:\\Users\\t\\.codex\\skills\\cx' } }, { on: true, recorded: false, can: { toggle: false, scope: false, remove: false }, note: 'On for every Codex session; Lattice Aspect does not choose Codex skills per session yet.', skill: { ...facts, runtime: 'codex', folder: 'C:\\Users\\t\\.codex\\skills\\cx' } });
    const mine = row({ id: 'skill:claude:user:notes', kind: 'skill', name: 'notes', origin: { type: 'git', url: 'https://example.com/notes.git' } }, { on: true, can: { toggle: true, scope: true, remove: true }, installed: { runtime: 'claude', level: 'user', folder: 'C:\\Users\\t\\.claude\\skills\\notes', hash: 'ab'.repeat(32), at, by: 'Robin' }, skill: { ...facts, runtime: 'claude', folder: 'C:\\Users\\t\\.claude\\skills\\notes' } });
    const skills = [
      { runtime: 'claude', label: 'Claude Code', supported: true, how: '', userFolder: 'C:\\Users\\t\\.claude\\skills', projectFolder: '<project>\\.claude\\skills', perSession: true, perSessionNote: 'Lattice Aspect hands its own Claude agents only the skills on for them.' },
      { runtime: 'grok', label: 'Grok', supported: false, how: 'No skill folder convention could be confirmed from its own files on this PC.', perSession: false, perSessionNote: '' },
    ];
    const html = render({ report: report([codex, mine], { skills }), onToggle: () => undefined, onScope: () => undefined, onRemove: () => undefined });
    for (const text of ['Claude Code</b>: your skills in C:\\Users\\t\\.claude\\skills', 'Grok</b>: not supported yet. No skill folder convention', 'On for every Codex session', 'Git https://example.com/notes.git', 'Folder</dt><dd class="sy-path" title="C:\\Users\\t\\.claude\\skills\\notes">', `by Lattice Aspect 3m ago, sha256 ${'ab'.repeat(6)}`])
      expect(html).toContain(text);
    expect(html.split('>Remove<').length - 1).toBe(1);
    expect(html.split('>Turn off<').length - 1).toBe(1);
  });

  it('the look before installing shows the files with sizes, the first lines, every script and what it may do', () => {
    const look = { source: { type: 'folder' as const, path: 'C:\\in\\writer' }, name: 'writer', description: 'Writes notes.', how: 'Read from the folder; nothing was copied or run.', manifest: validateManifest({ schema: 1, id: 'skill:claude:user:writer', kind: 'skill', name: 'writer', origin: { type: 'folder', path: 'C:\\in\\writer' }, may: { scripts: true, network: true } }).manifest!,
      facts: { runtime: 'claude', level: 'user' as const, folder: 'C:\\in\\writer', files: [{ path: 'SKILL.md', bytes: 2048, script: false }, { path: 'scripts/mark.js', bytes: 60, script: true }], moreFiles: 0, bytes: 2108, scan: { scripts: ['scripts/mark.js'], network: ['SKILL.md:10: curl https://example.com'], shell: [] }, firstLines: ['# Writer', 'Read the changelog.'] } };
    const html = renderToStaticMarkup(createElement(SkillLookView, { look }));
    for (const text of ['<b>writer</b>: Writes notes.', 'Runs scripts', 'Uses the network', 'May read anything it can reach (not declared, so assumed)', '# Writer\nRead the changelog.', 'Scripts: scripts/mark.js', 'Mentions the network: SKILL.md:10: curl https://example.com', 'scripts/mark.js <span class="faint">60 B, script', '2 files', 'nothing was copied or run'])
      expect(html).toContain(text);
  });

  it('assistants (4b.3, 4b.5): the client, its scopes in words, when its key lapses, its level in place of a switch, rotate and revoke', () => {
    const expiresAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const nova = row({ id: 'assistant:nova', kind: 'assistant', name: 'nova', origin: { type: 'built-in', note: 'MCP gateway client' }, needs: { tools: ['get_system_status', 'send_message'] }, may: { reads: 'nothing', scripts: false, network: true, acts: ['send'] } }, {
      on: true, recorded: false, can: { toggle: false, scope: false, remove: false, level: true }, note: 'Its level holds from its next call: Off refuses every call it makes and Read refuses those that act.',
      assistant: { clientId: 'nova', scopes: ['get_system_status', 'send_message'], scopesFrom: 'gateway', expiresAt, listed: true, revoked: false, level: 'act', basis: 'key' },
    });
    const assistants = { status: 'fresh' as const, statusAt: at, canIssue: true, address: 'http://127.0.0.1:4875/mcp', header: 'Authorization: Bearer <token>', maxHours: 720 };
    const html = render({ report: report([nova], { assistants }), onToggle: () => undefined, onScope: () => undefined, onRotate: () => Promise.reject(new Error('not here')), onRevoke: () => undefined, onAssistantLevel: () => undefined });
    for (const text of ['<dt>Client</dt><dd>nova</dd>', 'in 3 days', 'Read the state: whether Lattice Aspect is up', 'Send to team conversations: post into a team', 'Its level holds from its next call', 'aria-label="What nova may do"', 'aria-pressed="true">Read and act<', 'Read and act: it may use every tool its key holds', 'No level is set yet. Every assistant starts this way.', 'Rotate key', 'Revoke', 'http://127.0.0.1:4875/mcp', 'Authorization: Bearer &lt;token&gt;'])
      expect(html).toContain(text);
    // its switch and "who it is on for" of 4b.3 decided nothing, so neither is drawn
    expect(html).not.toContain('Turn off');
    expect(html).not.toContain('Who it is on for');
    expect(html).not.toContain('Reads nothing of yours');
    const key = { clientId: 'kepler', scopes: ['list_teams'], expiresAt, token: 'aos_mcp_shown_once', address: assistants.address, header: 'Authorization: Bearer aos_mcp_shown_once', config: '{}', tokenFile: { path: 'C:\\x\\kepler.token', removed: true }, once: 'This key is shown once, here.' };
    const shown = renderToStaticMarkup(createElement(KeyOnce, { k: key, onClose: () => undefined }));
    for (const text of ['aos_mcp_shown_once', 'Copy key', 'Copy header', 'Copy config', 'This key is shown once, here.', 'read it once and deleted the file']) expect(shown).toContain(text);
  });

  it('feeds (4b.4): address, kind, when it last answered, a failure, turn off and remove; how to turn AI news on', () => {
    const feed = row({ id: 'source:feed:abc', kind: 'source', name: 'Anthropic', version: 'page', may: { reads: 'nothing', scripts: false, network: true, acts: [] } }, {
      on: true, recorded: false, can: { toggle: true, scope: false, remove: true }, note: 'The news reader reads it for Home, not for an agent, so it has no per-agent scope.',
      source: { url: 'https://www.anthropic.com/news', feedKind: 'page', match: '/news/', lastAnswered: at, failed: 'answered 503', count: 4 },
    });
    const sources = { module: true, enabled: false, live: true, refreshMinutes: 60, turnOn: 'AI news is off, so no feed is read. To turn it on, set "news": { "enabled": true } in data/config.json.' };
    const html = render({ report: report([feed], { sources }), onToggle: () => undefined, onScope: () => undefined, onRemove: () => undefined });
    for (const text of ['https://www.anthropic.com/news', 'A page. Its headlines are links whose address contains /news/', '3m ago, 4 items kept', 'answered 503', 'Reads nothing of yours', 'Uses the network', 'Can&#x27;t send, write or start anything', 'Turn off', '>Remove<', 'AI news is off, so no feed is read'])
      expect(html).toContain(text);
    expect(html).not.toContain('Who it is on for');
  });

  it('groups by kind; a kind with nothing in it says what will come, with no controls', () => {
    const html = render({ report: report([]) });
    for (const heading of ['Skills', 'Assistants', 'Data sources']) expect(html).toContain(`<h3>${heading}</h3>`);
    expect(html).toContain(CONNECTION_KIND_COMING.assistant);
    expect(html).toContain(CONNECTION_KIND_COMING.source);
    expect(html).not.toContain('Turn on');
  });
});
