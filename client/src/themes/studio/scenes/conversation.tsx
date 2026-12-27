import { Activity, ArrowUp, Check, ChevronDown, FileCode2, ListChecks, Paperclip, Settings2, X } from 'lucide-react';
import { Markdown } from '../../../components/ui';
import { AgentMark, identStyle } from '../../../teams/identity';
import { Part, SceneRoot } from './common';
import type { Scene, SceneProps } from './types';
import type { PendingRequest } from '@shared/unified';
import { RequestFace } from '../../../agents/components/RequestFace';
import '../../../agents/components/components.css';
import '../../../agents/managed.css';
import '../../../panels/shared-conversation.css';
import '../../../panels/team.css';

/**
 * A conversation (Theme Studio scene): a managed conversation's header, scope line and transcript
 * (agents/ManagedConversation.tsx: the user's row, the step card of tool calls, a waiting request with its buttons, the
 * composer), an agent's reply rendered from Markdown as an observed conversation draws it (agents/AgentsView.tsx EventItem
 * through components/ui.tsx Markdown, imported: it takes plain text and reads nothing), one tool result card (ToolItem),
 * a team task row (panels/TeamPanel.tsx TaskRow) and the notices a blocked conversation shows. Sample words only.
 */

/** A waiting request, drawn by the request card's own face (agents/components/RequestFace.tsx): sample words, one option
 * picked. */
const ASKED = Date.parse('2026-01-05T09:44:00.000Z');
const REQUEST: PendingRequest = { id: 'sample-request', sessionId: 'sample', actionId: 'sample', nativeId: 'sample', nativeTurnId: 'sample-turn', itemId: 'sample', generation: 'sample', argsDigest: '0'.repeat(64), policyVersion: 1, binding: '0'.repeat(64), kind: 'input', title: 'The agent asks which build to run', detail: '', scope: 'Shell · in C:\\Sample\\project', questions: [{ id: 'build', question: 'Which sample build should run?', options: ['The quick build', 'The full build', 'No build for now'] }], decisions: ['answer', 'cancel'], state: 'pending', createdAt: new Date(ASKED).toISOString() };
const PICKED = { build: { choices: [1], own: false, other: '' } };

const REPLY = [
  '### Sample plan',
  '',
  'I read `sample.ts` and the [sample guide](https://example.invalid/guide). Three steps:',
  '',
  '1. Rename `loadItems` to `readItems`.',
  '2. Keep the old name as an alias for one release.',
  '3. Run the sample tests.',
  '',
  '```ts',
  'export const readItems = (list: string[]) => list.filter(Boolean);',
  'export const loadItems = readItems;',
  '```',
  '',
  '- Nothing outside `src/` changes.',
  '- **No** files are deleted.',
].join('\n');

function Composer({ text, active }: { text: string; active: boolean }) {
  return (
    <div className="ag-composer ag-simple managed-composer">
      <textarea aria-label="Message the agent (sample)" placeholder={active ? 'Message for the next reply…' : 'Message…'} defaultValue={text} readOnly maxLength={20000} />
      <div className="ag-composer-bar">
        <span className="faint">{text ? 'Saving draft…' : 'Draft saved'}{active ? ' · messages wait for the next reply' : ''}</span>
        <span className="grow" />
        <button type="button" className="btn ghost sm" aria-label="Attach files"><Paperclip size={14} /></button>
        {/* empty: Send stays disabled, as the app keeps it until there is text */}
        <button type="button" className="btn primary sm" aria-label={active ? 'Send after this reply' : 'Send message'} disabled={!text}><ArrowUp size={14} />{active ? 'Queue' : 'Send'}</button>
      </div>
    </div>
  );
}

function render({ narrow }: SceneProps) {
  return (
    <SceneRoot id="conversation" label="Conversation" narrow={narrow}>
      <div className="ths-convo">
        <div className="managed-conversation ths-managed">
          <header className="managed-header">
            <span className="managed-status">Sample runtime · working</span>
            <span className="faint">sample-model</span>
            <span className="grow" />
            <button type="button" className="btn ghost sm" aria-label="Runtime activity"><Activity size={14} /></button>
            <button type="button" className="btn ghost sm" aria-label="Context and configuration"><Settings2 size={14} /></button>
          </header>
          <div className="managed-scope">C:\Sample\project · Workspace edits · outcome open</div>
          <div className="sw-warn-note" role="alert">This sample conversation is blocked: its folder could not be read.</div>
          <div className="managed-waiting"><ListChecks size={14} /><span>1 request waiting</span><button type="button" className="btn sm">Open requests</button></div>
          <div className="managed-transcript ths-transcript">
            <article className="managed-message user">
              <div className="managed-message-meta">You <time>09:40</time></div>
              <div className="managed-message-text">Please rename loadItems to readItems in the sample project.</div>
            </article>
            <div className="ag-msg r-assistant">
              <div className="ag-who">Sample runtime<time>09:41</time></div>
              <div className="ag-body"><Markdown text={REPLY} /></div>
            </div>
            <div className="fr-steps" role="list" aria-label="3 tool calls">
              <div role="listitem" className="fr-step st-ok"><span className="fr-step-st" aria-label="succeeded"><Check size={11} /></span><b>Read</b><span className="fr-step-arg">src/sample.ts</span></div>
              <div role="listitem" className="fr-step st-err"><span className="fr-step-st" aria-label="failed"><X size={11} /></span><b>Run</b><span className="fr-step-arg">npm test -- sample</span></div>
              <div role="listitem" className="fr-step st-run"><span className="fr-step-st" aria-label="running"><span className="ag-spinner sm" /></span><b>Edit</b><span className="fr-step-arg">src/sample.ts</span></div>
            </div>
            <details className="ag-tool st-ok" open>
              <summary>
                <span className="ag-tool-icon"><FileCode2 size={13} /></span>
                <b>Read</b>
                <span className="ag-tool-sum">src/sample.ts</span>
                <span className="ag-tool-st st-ok" aria-label="succeeded"><Check size={12} /></span>
              </summary>
              <pre className="ag-tool-in">src/sample.ts</pre>
              <pre className="ag-tool-out">export const loadItems = (list: string[]) =&gt; list.filter(Boolean);</pre>
            </details>
            <details className="ag-tool st-err">
              <summary>
                <span className="ag-tool-icon"><FileCode2 size={13} /></span>
                <b>Run</b>
                <span className="ag-tool-sum">npm test -- sample</span>
                <span className="ag-tool-st st-err" aria-label="failed"><X size={12} /></span>
              </summary>
            </details>
            <article className="managed-message user echo e-refused" aria-label="Your message · Not sent">
              <div className="managed-message-meta">You <time>09:43</time> <span className="faint">· Not sent</span></div>
              <div className="managed-message-text">Also update the sample docs.</div>
              <div className="managed-send-note warn" role="alert">It was not sent: the sample conversation is blocked.<button type="button" className="btn ghost sm">Put back in composer</button></div>
            </article>
          </div>
          <details open className="managed-inline-request">
            <summary>{REQUEST.title}</summary>
            <RequestFace request={REQUEST} name="ths-request" picks={PICKED} />
          </details>
          <Composer text="" active={false} />
        </div>
        <div className="ths-convo-side">
          <Part title="Task board rows">
            <div className="team-group">
              <div className="team-group-head"><ChevronDown size={12} />Doing <span className="faint">2</span></div>
              <div className="team-task st-in-progress open">
                <button type="button" className="team-task-line" aria-expanded="true">
                  <span className="team-task-id">T3</span><span className="team-kind k-build">build</span><span className="team-task-title">Rename the sample loader</span>
                  <span className="team-owner claude" style={identStyle(0)}><AgentMark slot={0} />@agent-a</span>
                  <span className="team-task-status st-in-progress">In progress</span>
                </button>
              </div>
              <div className="team-task st-review">
                <button type="button" className="team-task-line" aria-expanded="false">
                  <span className="team-task-id">T4</span><span className="team-kind k-review">review</span><span className="team-task-title">Review the sample rename</span>
                  <span className="team-owner codex" style={identStyle(1)}><AgentMark slot={1} />@agent-b</span>
                  <span className="faint">after T3</span>
                  <span className="team-task-status st-review">Awaiting review</span>
                </button>
              </div>
              <div className="team-task st-done">
                <button type="button" className="team-task-line" aria-expanded="false">
                  <span className="team-task-id">T1</span><span className="team-kind k-research">research</span><span className="team-task-title">Find every sample caller</span>
                  <span className="team-task-status st-done">Done</span>
                </button>
              </div>
            </div>
          </Part>
          <Part title="Message box with text · Send after this reply, while a reply runs">
            <Composer text="Also check the sample tests." active />
          </Part>
        </div>
      </div>
    </SceneRoot>
  );
}

export const conversationScene: Scene = {
  id: 'conversation',
  label: 'Conversation',
  about: 'Your message, an agent’s Markdown reply, tool steps and results, a task row, an approval, notices and the composer.',
  render,
};
