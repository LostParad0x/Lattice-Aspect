import { useState } from 'react';
import type { VoicePath } from '@shared/voice';
import { useModuleOn } from '../modules';
import { useApp } from '../store';
import { useVoice } from './store';
import { voiceApi } from './voice-api';

/** What holds the next call, chosen in the Voice panel itself (2026-12-25; the owner: "I don't see where I can select
 * GPT-Live"). It is Voice settings' "Voice path for calls": the panel opened on Voice setup's card, which sets up Voice
 * talk and moves calls to it, and nothing there named GPT-Live. */
export function VoicePathChoice({ onSetUpTalk }: { onSetUpTalk: () => void }) {
  const path = useVoice((s) => s.status?.path);
  const refresh = useVoice((s) => s.refresh);
  const talkOn = useModuleOn('voice-talk');
  const toast = useApp((s) => s.toast);
  const [busy, setBusy] = useState(false);
  if (!path) return null;
  const pick = async (next: VoicePath) => {
    if (next === path) return;
    // Voice talk is an optional part: until it is on, its setup is what turns it on and moves calls to it
    if (next === 'talk' && !talkOn) { onSetUpTalk(); return; }
    setBusy(true);
    try {
      await voiceApi.saveTalk({ path: next });
      await refresh();
      toast(next === 'live' ? 'Calls use GPT-Live.' : 'Calls use Voice talk.', 'ok');
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  return <PathChoiceBody path={path} busy={busy} onPick={(p) => void pick(p)} />;
}

export function PathChoiceBody({ path, busy = false, onPick }: { path: VoicePath; busy?: boolean; onPick: (path: VoicePath) => void }) {
  return (
    <div className="vc-path">
      <span className="vc-path-name" id="vc-path-name">Calls use</span>
      <div className="seg" role="group" aria-labelledby="vc-path-name">
        <button type="button" aria-pressed={path === 'live'} disabled={busy} onClick={() => onPick('live')}>GPT-Live</button>
        <button type="button" aria-pressed={path === 'talk'} disabled={busy} onClick={() => onPick('talk')}>Voice talk</button>
      </div>
      <span className="vc-path-about">
        {path === 'live'
          ? 'ChatGPT’s live voice, on your ChatGPT plan. It needs Hermes Agent, and Codex signed in with ChatGPT.'
          : 'Your own agent answers, in the voice you set up below.'}
      </span>
    </div>
  );
}
