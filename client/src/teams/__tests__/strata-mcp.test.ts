import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MCP_EVERY } from '@shared/access';
import { connectionWords, mcpRuntimeNote } from '@shared/connections';
import { STRATA_MCP_REVIEW, STRATA_MCP_UNCONFINED, type StrataMcpServerInfo } from '@shared/strata-mcp';
import { StrataMcpServers } from '../strata-mcp';
import { McpServers, draftOf, stampedFrom } from '../permissions';

/** Local · Strata's MCP servers in its Permissions (the owner, 2026-11-11; shared/strata-mcp.ts). */
const esc = (s: string) => s.replace(/'/g, '&#x27;').replace(/"/g, '&quot;');
const servers: StrataMcpServerInfo[] = [
  { name: 'github', source: 'Claude (~/.claude.json)', transport: 'stdio', endpoint: 'github-mcp.exe', local: true, available: true, from: 'claude', connection: 'mcp:claude:github', alsoIn: ['codex'] },
  { name: 'docs', source: 'Codex (~/.codex/config.toml)', transport: 'http', endpoint: 'https://mcp.example.com/mcp', local: false, available: true, from: 'codex', connection: 'mcp:codex:docs' },
  { name: 'odd', source: 'Gemini (~/.gemini/config/mcp_config.json)', transport: 'unknown', local: false, available: false, reason: 'Its definition has neither a command nor a serverUrl.', from: 'antigravity', connection: 'mcp:antigravity:odd' },
];
const view = (p: Partial<Parameters<typeof StrataMcpServers>[0]> = {}) => renderToStaticMarkup(createElement(StrataMcpServers, { value: [], read: [], access: 'standard', network: 'on', approvals: 'ask', onChange: () => undefined, servers, marks: { 'mcp:claude:github': ['get_issue', 'search_issues'] }, ...p }));
const chosen = (html: string, name: string) => html.match(new RegExp(`aria-label="What it may do through ${name}">(.*?)</div>`))?.[1]?.match(/aria-checked="true"[^>]*>([^<]+)</)?.[1];

describe('Local · Strata\'s MCP servers in its Permissions', () => {
  it('Project Restricted: none, and why, with a way to take off any chosen', () => {
    const html = view({ access: 'restricted', value: ['github'], notUsed: createElement('p', null, 'github is chosen but not used here') });
    expect(html).toContain(esc(mcpRuntimeNote('local:strata')));
    expect(mcpRuntimeNote('local:strata')).toMatch(/In Project Restricted it has none, because the app can't keep a server program inside a folder on Windows/);
    expect(html).toContain('github is chosen but not used here');
    expect(html).not.toContain('What it may do through');
    // and the editor's own section sends a Strata agent there, never to Hermes' note
    const section = renderToStaticMarkup(createElement(McpServers, { provider: 'local', value: [], read: [], access: 'restricted', network: 'off', approvals: 'ask', onChange: () => undefined }));
    expect(section).toContain(esc(mcpRuntimeNote('local:strata')));
    expect(section).not.toContain(esc(mcpRuntimeNote('local:hermes')));
  });

  it('Standard Local: each server off, read, or read and act, where it is read from, and what the chosen level means', () => {
    const html = view({ value: ['github'], read: ['docs'] });
    expect(chosen(html, 'github')).toBe('Read and act');
    expect(chosen(html, 'docs')).toBe('Read');
    expect(chosen(html, 'odd')).toBe('Off');
    expect(html).toContain('stdio github-mcp.exe · from Claude (also in Codex, not used)');
    expect(html).toContain('http https://mcp.example.com/mcp (remote) · from Codex');
    expect(html).toContain('Its definition has neither a command nor a serverUrl.');
    // Read names the tools marked for the server it runs (none for docs, so none of its tools)
    expect(html).toContain(esc(connectionWords('mcp', 'act')));
    expect(html).toContain(esc(connectionWords('mcp', 'read', { reads: [] })));
    // what no setting holds, and how calls run: Ask
    expect(html).toContain(esc(STRATA_MCP_UNCONFINED));
    expect(html).toContain('a tool that acts waits for your approval in Requests, which shows the server, the tool and the exact arguments it will send');
    expect(view({ value: ['github'], approvals: 'trusted' })).toContain('Lattice Aspect makes every call itself, without asking (Trusted).');
    expect(view({ value: ['github'], role: 'review' })).toContain(esc(STRATA_MCP_REVIEW));
  });

  it('every server, a remote one while the network is Off, and a server since removed', () => {
    expect(view({ value: [MCP_EVERY] })).toMatch(/<input type="checkbox" checked=""[^>]*\/> <span><strong>Every server<\/strong>/);
    const off = view({ network: 'off' });
    expect(off).toMatch(/title="A remote server, reached over the network\. Turn the network On to use it\."/);
    const gone = view({ value: ['removed'] });
    expect(gone).toContain('It’s no longer in your settings. Take it off.');
    expect(chosen(gone, 'removed')).toBe('Read and act');
    expect(view()).toContain('Off unless named: none of your MCP servers is started for this agent.');
  });

  it('a draft keeps a Strata agent\'s servers, and the stored contract follows (9 only when it names one)', () => {
    const d = draftOf('local', { model: 'strata:m', policy: 'workspace', access: 'standard', network: 'on', mcp: ['github'], mcpRead: ['docs'], trustRuntime: true });
    expect(d).toMatchObject({ access: 'standard', localRuntime: 'strata', mcp: ['github'], mcpRead: ['docs'] });
    expect(stampedFrom('local', { model: 'strata:m' }, d).accessContract).toBe(9);
    expect(stampedFrom('local', { model: 'strata:m' }, { ...d, mcp: [], mcpRead: [] }).accessContract).toBe(8);
  });
});
