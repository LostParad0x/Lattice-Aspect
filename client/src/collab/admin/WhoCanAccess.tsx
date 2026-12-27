import { useId, useState } from 'react';
import type { AccessView } from '@shared/collab/lifecycle';
import { PROJECT_SCOPE, TOKEN_RE } from '@shared/collab/ids';
import { refusalOf, type Refusal } from '../flows';
import { RefusalBanner, usePeople } from '../tabkit/ui';
import { adminApi } from './api';
import { AccessResult } from './AdminViews';

/**
 * "Who can access this?" (package P3, BRIEF 14): for a scope or a resource the person holds, each member who reaches it,
 * why, and what they may do there, and the devices whose owners let others' requests run work in it. A thing the person
 * does not hold answers exactly as one that does not exist. Other tabs place it on a restricted resource with
 * `<WhoCanAccess projectId resourceId />` (or `scopeId`); with neither, it asks which.
 */
export function WhoCanAccess({ projectId, scopeId, resourceId }: { projectId: string; scopeId?: string; resourceId?: string }) {
  const { people, me } = usePeople(projectId);
  const id = useId();
  const fixed = scopeId ?? resourceId;
  const [kind, setKind] = useState<'scope' | 'resource'>(resourceId ? 'resource' : 'scope');
  const [text, setText] = useState('');
  const [answer, setAnswer] = useState<AccessView | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);
  const ask = async (q: { scope: string } | { resource: string }) => {
    setBusy(true); setRefusal(null); setAnswer(null);
    try { setAnswer(await adminApi.access(projectId, q)); } catch (error) { setRefusal(refusalOf(error)); } finally { setBusy(false); }
  };
  const typed = text.trim();
  const valid = TOKEN_RE.test(typed);
  return <div className="p3-who">
    {fixed ? <button className="btn sm" onClick={() => void ask(resourceId ? { resource: resourceId } : { scope: scopeId! })} disabled={busy}>Who can access this?</button> : <>
      <div className="tl-row">
        <button className="btn sm" onClick={() => void ask({ scope: PROJECT_SCOPE })} disabled={busy}>The whole project</button>
        <span className="faint">or a scope or resource by its id:</span>
      </div>
      <form className="tl-row p3-who-form" onSubmit={(e) => { e.preventDefault(); if (valid) void ask(kind === 'scope' ? { scope: typed } : { resource: typed }); }}>
        <label className="sr-only" htmlFor={`${id}-kind`}>Kind</label>
        <select id={`${id}-kind`} className="select sm" value={kind} onChange={(e) => setKind(e.target.value as 'scope' | 'resource')}><option value="scope">Scope</option><option value="resource">Resource</option></select>
        <label className="sr-only" htmlFor={`${id}-id`}>Its id</label>
        <input id={`${id}-id`} className="input sm" value={text} onChange={(e) => setText(e.target.value)} placeholder="its id" spellCheck={false} />
        <button className="btn sm" type="submit" disabled={!valid || busy}>Look up</button>
      </form>
    </>}
    {busy ? <p className="shp-quiet" role="status">Looking…</p> : null}
    <RefusalBanner refusal={refusal} onDismiss={() => setRefusal(null)} />
    {answer ? <AccessResult access={answer} people={people} me={me} /> : null}
  </div>;
}
