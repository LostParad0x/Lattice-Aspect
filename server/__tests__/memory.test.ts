import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { applyProposalText } from '../memory.js';
import { testApp, call } from './helpers.js';

const NOTE = `---
type: project
status: active
updated: 2026-09-30
---
# Lattice Aspect

Intro paragraph that must survive.

## Status
Old status line.

## Decisions
- keep me
`;

describe('applyProposalText', () => {
  it('replaces only the targeted section, bumps updated:, keeps everything else', () => {
    const out = applyProposalText(NOTE, { section: 'Status', proposedText: '## Status\nNew status line.\n' });
    expect(out).toContain('Intro paragraph that must survive.');
    expect(out).toContain('## Status\nNew status line.');
    expect(out).not.toContain('Old status line.');
    expect(out).toContain('## Decisions\n- keep me');
    expect(out).toMatch(/updated: \d{4}-\d{2}-\d{2}/);
    expect(out).not.toContain('updated: 2026-09-30');
    expect(out.startsWith('---\ntype: project')).toBe(true);
  });

  it('appends when no section is given and preserves CRLF line endings', () => {
    const crlf = NOTE.replace(/\n/g, '\r\n');
    const out = applyProposalText(crlf, { section: null, proposedText: '## New\nhello' });
    expect(out.includes('\r\n')).toBe(true);
    expect(out.split('\r\n').length).toBeGreaterThan(5);
    expect(out).toContain('## New\r\nhello');
    expect(out.replace(/\r\n/g, '\n')).toContain('- keep me\n\n## New');
  });
});

describe('memory review flow', () => {
  it('creates, approves, applies to scratch; refuses the vault itself (not the owner, or a folder not made editable) and stale writes without losing the proposal', async () => {
    const { app, ctx, config } = testApp({ vault: true, vaultFiles: { '03 - Projects/Lattice Aspect.md': NOTE } });
    const created = await call(app, 'POST', '/api/memory', { targetNotePath: '03 - Projects/Lattice Aspect.md', section: 'Status', proposedText: '## Status\nFirst build running.', reason: 'milestone', source: { origin: 'agent', name: 'claude' } });
    expect(created.status).toBe(201);
    const id = created.json.id as string;
    expect(created.json.originalExcerpt).toContain('Old status line.');
    // cannot apply before approval
    const early = await call(app, 'POST', `/api/memory/${id}/apply`, { target: 'scratch' });
    expect(early.status).toBe(409);
    await call(app, 'POST', `/api/memory/${id}/review`, { status: 'approved' });
    // the vault itself is written only by the owner's own act (upgrade plan 2.4): without the app's Origin and this
    // start's approval token the request is refused; with them, a note in a folder the owner has not made editable is
    // not written (501) and the proposal stays approved
    expect((await call(app, 'POST', `/api/memory/${id}/apply`, { target: 'canonical' })).status).toBe(403);
    const canon = await call(app, 'POST', `/api/memory/${id}/apply`, { target: 'canonical' }, { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': ctx.orchestration.approvalToken });
    expect(canon.status).toBe(501);
    expect(canon.json.error).toMatch(/not in a notes folder you made editable/);
    expect(ctx.store.state.memoryProposals[0]!.status).toBe('approved');
    expect(fs.readFileSync(path.join(config.vaultPath!, '03 - Projects/Lattice Aspect.md'), 'utf8')).toBe(NOTE);
    // preview shows the diff without writing
    const prev = await call(app, 'GET', `/api/memory/${id}/preview`);
    expect(prev.json.next).toContain('First build running.');
    expect(prev.json.stale).toBe(false);
    // the canonical note changes underneath → stale refusal, proposal kept
    fs.writeFileSync(path.join(config.vaultPath!, '03 - Projects/Lattice Aspect.md'), NOTE.replace('Old status line.', 'Someone else edited this.'), 'utf8');
    const stale = await call(app, 'POST', `/api/memory/${id}/apply`, { target: 'scratch' });
    expect(stale.status).toBe(409);
    expect(stale.json.code).toBe('STALE');
    expect(ctx.store.state.memoryProposals[0]!.status).toBe('stale');
    expect(ctx.store.state.memoryProposals[0]!.proposedText).toContain('First build running.');
    expect(fs.existsSync(path.join(config.memory.scratchVaultDir, '03 - Projects/Lattice Aspect.md'))).toBe(false);
    // rebase + approve + apply to scratch succeeds and preserves unrelated text + history copy
    await call(app, 'POST', `/api/memory/${id}/rebase`, {});
    await call(app, 'POST', `/api/memory/${id}/review`, { status: 'approved' });
    const applied = await call(app, 'POST', `/api/memory/${id}/apply`, { target: 'scratch' });
    expect(applied.status).toBe(200);
    const scratch = fs.readFileSync(path.join(config.memory.scratchVaultDir, '03 - Projects/Lattice Aspect.md'), 'utf8');
    expect(scratch).toContain('Intro paragraph that must survive.');
    expect(scratch).toContain('First build running.');
    expect(scratch).toContain('- keep me');
    expect(scratch).not.toContain('Someone else edited this.');
    expect(fs.existsSync(applied.json.historyPath)).toBe(true);
    // canonical vault untouched throughout
    expect(fs.readFileSync(path.join(config.vaultPath!, '03 - Projects/Lattice Aspect.md'), 'utf8')).toContain('Someone else edited this.');
    expect(ctx.store.state.memoryProposals[0]!.status).toBe('applied');
    expect(ctx.store.state.memoryProposals[0]!.appliedTo).toBe('scratch');
  });
});
