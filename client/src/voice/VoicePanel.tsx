import { useEffect, useRef, useState } from 'react';
import { AudioLines, Settings2 } from 'lucide-react';
import type { PanelProps } from '../panels/types';
import { shellNavigator } from '../store';
import { VoiceCallBody } from './VoiceCall';
import { VoicePathChoice } from './VoicePathChoice';
import { VoiceSetupSection } from './VoiceSetupCard';
import { useVoice } from './store';

/** The Voice tool (2026-10-29): the same call as the top bar's, with room for the transcript and what was done. Since
 * 2026-11-23 it opens on the one-press voice setup's card (VoiceSetupCard.tsx), above the call. Since 2026-11-27 (F5)
 * it carries dedicated Voice setup and Voice settings buttons and accepts `params.setup` so the panel, the top-bar
 * popover and the first-run home all open the same Voice setup view. */
export default function VoicePanel({ params }: PanelProps) {
  const v = useVoice();
  const nav = shellNavigator();
  const live = v.phase === 'live' || v.phase === 'starting' || v.phase === 'ending';
  const [setupOpen, setSetupOpen] = useState(Boolean(params?.setup));
  const setupRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (params?.setup) {
      setSetupOpen(true);
      setupRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [params?.setup]);
  const openSetup = () => {
    setSetupOpen(true);
    setupRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const openSettings = () => nav?.openSettings('voice');
  return (
    <div className="vc-panel">
      {live ? null : (
        <>
          <div className="vc-panel-bar" role="toolbar" aria-label="Voice setup and settings">
            <button type="button" className="btn sm" onClick={openSetup}><AudioLines size={13} aria-hidden /> Voice setup</button>
            <button type="button" className="btn sm ghost" onClick={openSettings}><Settings2 size={13} aria-hidden /> Voice settings</button>
          </div>
          <VoicePathChoice onSetUpTalk={openSetup} />
          <div ref={setupRef}>
            <VoiceSetupSection
              open={setupOpen}
              onOpen={setSetupOpen}
              onOpenModules={() => nav?.openSettings('modules')}
              onOpenLocalModels={nav?.openLocalModels ? () => nav.openLocalModels!() : undefined}
              onOpenSettings={openSettings}
              // the call's own Start, with its own blockers: pressed only by the owner
              onStartCall={() => { void v.refresh().then(() => v.start(false)); }}
              canStart={!!v.status && v.status.blockers.length === 0}
              onPressed={() => void v.refresh()}
            />
          </div>
        </>
      )}
      <VoiceCallBody onOpenSettings={openSettings} onOpenSetup={openSetup} />
    </div>
  );
}
