import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { moduleStates } from '@shared/modules';
import { setModules } from '../../modules';
import { offeredPanelTypes, panelModuleOff, PANEL_TYPES } from '../../panels/registry';
import { IssueChips } from '../IssueChip';
import { FileIssueButton } from '../MessageIssue';

/**
 * The issues module off (BUILD-RECORD rule 7): no Issues panel offered anywhere (a saved one says the module is off), no
 * issue chips on tasks, no "File an issue" on messages. On: all of them. The palette's rows and commands are covered in
 * workspaces/commands.test.ts.
 */

afterEach(() => setModules(undefined));
const refs = [{ issueId: 'iss_142', projectId: 'agentic-os', key: 'AOS-142', at: '2026-11-19T10:00:00.000Z' }];
const message = { conversationKind: 'managed' as const, conversationId: 'a'.repeat(32), seq: 4, label: 'Builder', who: 'Codex', text: 'It crashed' };

describe('the issues module', () => {
  it('off: the panel is not offered, a saved one is known and says its module is off, chips and message actions are not drawn', () => {
    setModules(moduleStates({ issues: false }));
    expect(offeredPanelTypes().map((t) => t.type)).not.toContain('issues');
    expect(PANEL_TYPES.map((t) => t.type)).toContain('issues');
    expect(panelModuleOff('issues', { issueProject: 'agentic-os', issueId: 'iss_142' })).toBe('issues');
    expect(renderToStaticMarkup(createElement(IssueChips, { refs }))).toBe('');
    expect(renderToStaticMarkup(createElement(FileIssueButton, { message }))).toBe('');
  });

  it('on: the panel is offered under Work, chips open their issue, and a message offers “File an issue”', () => {
    setModules(moduleStates({ issues: true }));
    const def = offeredPanelTypes().find((t) => t.type === 'issues');
    expect(def).toMatchObject({ title: 'Issues', category: 'Work', module: 'issues' });
    expect(panelModuleOff('issues')).toBeUndefined();
    const chips = renderToStaticMarkup(createElement(IssueChips, { refs }));
    expect(chips).toContain('aria-label="Open issue AOS-142"');
    expect(chips).toContain('AOS-142');
    expect(renderToStaticMarkup(createElement(FileIssueButton, { message }))).toContain('aria-label="File an issue from this message"');
    // a provisional message (no number yet) offers nothing
    expect(renderToStaticMarkup(createElement(FileIssueButton, { message: { ...message, seq: 0 } }))).toBe('');
  });
});
