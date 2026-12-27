import { useEffect, useState } from 'react';
import { boundedRead } from '../agents/bounded-read';
import { guideApi } from './api';

export function NativeOpenCodeModels({ model, onModel }: { model: string; onModel: (id: string) => void }) {
  const [attempt, setAttempt] = useState(0);
  const [models, setModels] = useState<Awaited<ReturnType<typeof guideApi.openCodeModels>>['models']>();
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setModels(undefined); setError('');
    void boundedRead(guideApi.openCodeModels(), 'OpenCode took too long to list its models.').then(
      r => { if (live) setModels(r.models); },
      e => { if (live) { setError((e as Error).message); void guideApi.noteReadFailure({ runtime: 'opencode', stage: 'models' }).catch(() => undefined); } },
    );
    return () => { live = false; };
  }, [attempt]);
  const listed = models?.some(item => item.id === model);
  return <>
    <label>Model from OpenCode<select disabled={!models?.length} value={listed ? model : ''} onChange={e => onModel(e.target.value)}>
      <option value="">{models === undefined && !error ? 'Reading OpenCode models…' : 'Choose a provider/model'}</option>
      {models?.map(item => <option key={item.id} value={item.id}>{item.id}{item.connected ? ' · configured connection' : ''}</option>)}
    </select></label>
    <label>Or enter your OpenCode provider/model<input autoComplete="off" spellCheck={false} value={model} onChange={e => onModel(e.target.value)} /></label>
    {error || models?.length === 0 ? <p role="status">{error || 'OpenCode listed no recognizable model IDs. Enter the provider/model you use in OpenCode.'}</p> : null}
    <button type="button" disabled={!models && !error} className="btn ghost sm" onClick={() => setAttempt(n => n + 1)}>Check OpenCode models again</button>
  </>;
}
