import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { describeAccess } from '@shared/access';
import type { Backend } from '@shared/unified';
import { AccessDetails } from '../access';
import { ToolGrants, crewAccessNote, draftEdits, draftOf, draftRules, trustedToolsLine } from '../permissions';

/** The Tools rows of the Permissions form (the owner, 2026-11-12): a row that
 * is not a tool group for the runtime shows the agent's real state, on or off and what decides it, never a greyed box that
 * reads as unavailable while the agent has the tool. Image generation and computer use on Claude keep their own reasons. */
const view = (provider: Backend, config: Parameters<typeof draftOf>[1]) => {
  const d = draftOf(provider, config, true);
  // as the editor hands it over: a Strata draft in Standard Local takes the rows, as Project Restricted does
  return renderToStaticMarkup(createElement(ToolGrants, { provider, value: d.grants, write: draftEdits(provider, d), rules: draftRules(provider, d), restricted: d.access === 'restricted' || d.localRuntime === 'strata', onChange: () => undefined }));
};
const esc = (s: string) => s.replace(/'/g, '&#x27;');
/** One row of the list, by its label. */
const row = (html: string, label: string) => html.split(/(?=<label|<div class="perm-state-row)/).find((part) => part.includes(`<strong>${label}</strong>`)) ?? '';

describe('the owner\'s Trusted Claude reviewer, Standard Local, network on', () => {
  const html = view('claude', { model: 'm', policy: 'review', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true });
  it('Shell commands and Web pages read On, with what decides it, and are not greyed out boxes', () => {
    const shell = row(html, 'Shell commands'), web = row(html, 'Web pages');
    expect(shell).toContain('class="perm-state-row on"');
    expect(shell).toContain('On: Trusted in Standard Local (PowerShell and Bash, every command runs without asking; in the foreground or the background, and Stop ends them).');
    expect(shell).not.toContain('disabled');
    expect(shell).toContain('uses your access');
    expect(web).toContain('class="perm-state-row on"');
    expect(web).toContain('On: its network is On.');
  });
  it('the line under the Tools says the unticked groups wait for a tick and every other tool is its own, in any role', () => {
    expect(html).toContain('Off unless switched on: these wait for your tick. It has every other tool its AI tool has, in any role (Trusted in Standard Local).');
    expect(html).not.toContain('it has only the tools its role');
    // below Trusted the line is as it was
    expect(view('claude', { model: 'm', policy: 'review', access: 'standard', approvals: 'scoped', network: 'on', trustRuntime: true })).toContain('Off unless switched on: it has only the tools its role, filesystem access and network give it.');
  });
  it('the effective permissions say the same of its extra tools', () => {
    const details = (approvals: 'trusted' | 'scoped') => renderToStaticMarkup(createElement(AccessDetails, { summary: describeAccess({ provider: 'claude', config: { policy: 'review', access: 'standard', approvals, network: 'on' }, cwd: 'C:\\work' }) }));
    expect(details('trusted')).toContain('none ticked (it has every other tool its AI tool has, in any role: Trusted in Standard Local)');
    expect(details('scoped')).toContain('none (only what its role, folder access and network give it)');
  });
  it('a tool Claude truly does not have keeps its own reason, in the greyed box', () => {
    expect(row(html, 'Image generation')).toContain('class="off"');
    expect(row(html, 'Image generation')).toContain('Claude Code has no native image generation.');
    expect(row(html, 'Computer use')).toContain(esc('Computer use belongs to the Claude desktop app, not Claude Code.'));
  });
});

describe('below Trusted, and where something else decides', () => {
  it('a Claude reviewer below Trusted with its network off: both rows read Off, saying why', () => {
    const html = view('claude', { model: 'm', policy: 'review', access: 'restricted', network: 'off', trustRuntime: true });
    expect(row(html, 'Shell commands')).toContain('Off: Project Restricted has no shell (Standard Local has one).');
    expect(row(html, 'Web pages')).toContain(esc('Off: this agent\'s network is Off'));
    const std = view('claude', { model: 'm', policy: 'review', access: 'standard', approvals: 'scoped', network: 'on', trustRuntime: true });
    expect(row(std, 'Shell commands')).toContain('Off: its role doesn&#x27;t write and it isn&#x27;t Trusted (Trusted in Standard Local gives every tool in any role).');
  });
  it('Codex\'s plan tool reads On (it always has it), not as a tool it cannot have', () => {
    const html = view('codex', { model: 'm', policy: 'review', access: 'standard', trustRuntime: true });
    expect(row(html, 'Plan and task list')).toContain('class="perm-state-row on"');
    expect(row(html, 'Plan and task list')).toContain('On: Codex always has its plan tool.');
  });
  it('a Strata reviewer: its command tool reads On under Trusted in Standard Local and Off below it', () => {
    const on = view('local', { model: 'strata:m', policy: 'review', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true });
    expect(row(on, 'Shell commands')).toContain(esc('On: the app\'s command tool, in Windows PowerShell in its folder, without asking (Trusted).'));
    expect(row(on, 'Web pages')).toContain('On: the app&#x27;s page reader, while its network is On.');
    const off = view('local', { model: 'strata:m', policy: 'review', access: 'standard', approvals: 'scoped', network: 'on', trustRuntime: true });
    expect(row(off, 'Shell commands')).toContain('Off: no command tool in a role that doesn&#x27;t write, below Trusted');
  });
});

/** Review of the every-tool package (2026-11-12): the line under Tools for a Trusted agent said "these groups wait for your
 * tick" on every runtime, true only for Claude. Each runtime now has its own true sentence. */
describe('the line under Tools for a Trusted agent, runtime by runtime', () => {
  const CLAUDE_LINE = 'Off unless switched on: these wait for your tick. It has every other tool its AI tool has, in any role (Trusted in Standard Local).';
  it('a Trusted Codex: its own Codex setup decides the groups, and a tick only adds its usage note; ticked or not, never Claude\'s line', () => {
    for (const grants of [undefined, ['subagents' as const]]) {
      const html = view('codex', { model: 'm', policy: 'review', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true, ...(grants ? { grants } : {}) });
      expect(html).toContain(esc(trustedToolsLine('codex')));
      expect(trustedToolsLine('codex')).toMatch(/^Under Trusted, your own Codex setup decides which of these are on\. A tick here only tells the model how to use it/);
      expect(html).not.toContain(CLAUDE_LINE);
      expect(html).not.toContain('still apply to every call');
    }
    // below Trusted it reads as before
    expect(view('codex', { model: 'm', policy: 'review', access: 'standard', approvals: 'scoped', network: 'on', trustRuntime: true })).toContain('Off unless switched on: it has only the tools its role, filesystem access and network give it.');
  });
  it('a Trusted Strata in Standard Local: no tool groups wait for a tick, and what it has is said', () => {
    const html = view('local', { model: 'strata:m', policy: 'review', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true });
    expect(html).toContain(esc(trustedToolsLine('local')));
    expect(trustedToolsLine('local')).toMatch(/^Lattice Aspect has no extra tool groups for Local · Strata: it has every tool Lattice Aspect gives it \(its file tools, run_command/);
    expect(html).not.toContain(CLAUDE_LINE);
    // Project Restricted is not Trusted's: the line below Trusted
    expect(view('local', { model: 'strata:m', policy: 'review', access: 'restricted', approvals: 'trusted', trustRuntime: true })).toContain('Off unless switched on: it has only the tools its role, filesystem access and network give it.');
  });
  it('a Trusted Grok or Cursor: no tool groups in Lattice Aspect, every tool of its runtime, its own MCP servers included', () => {
    for (const provider of ['grok'] as const) {
      const html = view(provider, { model: 'm', policy: 'review', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true });
      expect(html).toContain(esc(trustedToolsLine(provider)));
      expect(html).not.toContain(CLAUDE_LINE);
    }
    expect(trustedToolsLine('grok')).toBe('Lattice Aspect has no extra tool groups for Grok: it has every tool its runtime has, its own MCP servers included, in any role (Trusted in Standard Local).');
  });
  it('Claude keeps its line', () => {
    expect(view('claude', { model: 'm', policy: 'review', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true })).toContain(CLAUDE_LINE);
  });
});

describe('older words made true (review of the every-tool package, 2026-11-12)', () => {
  it('a Trusted Codex\'s effective permissions no longer say its MCP servers stay off: its own Codex setup runs them', () => {
    const details = (approvals: 'trusted' | 'scoped') => renderToStaticMarkup(createElement(AccessDetails, { summary: describeAccess({ provider: 'codex', config: { policy: 'review', access: 'standard', approvals, network: 'on' }, cwd: 'C:\\work' }) }));
    expect(details('trusted')).toContain('none named here, but every MCP server in your Codex setup is on for it (Trusted runs your own Codex setup)');
    expect(details('trusted')).not.toContain('your MCP servers stay off for it');
    expect(details('scoped')).toContain('none (your MCP servers stay off for it)');
  });
  it('Grok\'s reviewer below Trusted is told its edits and commands are refused, not asked about', () => {
    for (const approvals of ['ask', 'scoped'] as const) {
      const note = crewAccessNote('grok', { role: 'review', approvals, network: 'off' });
      expect(note).toMatch(/^Grok only reviews \(Review, not Trusted\): it reads and searches, and every edit and command it asks for is refused without asking/);
      expect(note).not.toMatch(/asks before every edit and command/);
      expect(note).toMatch(/Lattice Aspect requests its read-only sandbox profile, which Grok enforces on Linux and macOS only/);
    }
    expect(crewAccessNote('grok', { role: 'edit', approvals: 'ask', network: 'off' })).toMatch(/^Grok asks before every edit and command \(the Requests panel\)/);
    expect(crewAccessNote('grok', { role: 'review', approvals: 'trusted', network: 'on' })).toMatch(/in the Review role too: it runs as its Edit role does.*The app gives it no sandbox, so Grok's own setting decides/);
  });
});

// 2026-11-12, live: the owner looked at his Grok agent's Tools, nine greyed boxes, and read it as "it has no tools".
describe('a runtime with no tool group to tick says what the agent has', () => {
  it('Grok: its own tools, and Lattice Aspect\'s own handed on every turn; Cursor: its own, and Lattice Aspect\'s handed too (since 2026-11-20), its own approval in the way below Trusted; Strata: what Lattice Aspect gives it', async () => {
    const { runtimeToolsLine } = await import('../permissions.js');
    expect(runtimeToolsLine('grok')).toMatch(/all of its own tools/);
    expect(runtimeToolsLine('grok')).toMatch(/Lattice Aspect also hands it its own tools on every turn: searching, reading and listing your notes/);
    expect(runtimeToolsLine('local', { localRuntime: 'strata', access: 'standard' })).toMatch(/every tool Lattice Aspect gives it/);
    for (const p of ['grok', 'local'] as const) expect(runtimeToolsLine(p)).toMatch(/no extra groups to tick/);
  });
});
