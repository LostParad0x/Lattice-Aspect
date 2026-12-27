import { useEffect, useRef, useState } from 'react';
import { AudioLines, CircleAlert, CircleCheck } from 'lucide-react';
import { LIVE_VOICES, type VoiceHermesCapabilities, type VoiceLimits, type VoiceStatus } from '@shared/voice';
import { useApp } from '../store';
import { dock } from '../workspaces/dock';
import { voiceApi } from './voice-api';
import { useVoice } from './store';
import { VoiceDetails, clock } from './VoiceCall';
import { VoiceTalkSettings } from './VoiceTalkSettings';
import { SetGroup, SetLabel, SetNote, SetRow, Toggle } from '../workspaces/settings/rows';

/**
 * Voice in Settings (2026-10-29; on the ChatGPT subscription since 2026-11-02, docs/voice/README.md): whether the voice
 * worker's pieces are on this PC (Hermes's Python, the vendored Hermes Live Voice worker, codex.exe), the voice, the
 * limits the app enforces and what has been used. There is no key: calls run on the Codex CLI's own ChatGPT sign-in.
 * Changed on the PC or from a paired device through the remote door.
 */
const LIMITS: Array<{ key: keyof VoiceLimits; id: string; label: string; hint: string; min: number; max: number; step: number; unit: string }> = [
  { key: 'maxCallMinutes', id: 'voice-limit-call', label: 'One call at most', hint: 'The longest one voice call may run.', min: 1, max: 120, step: 1, unit: 'min' },
  { key: 'dailyMinutes', id: 'voice-limit-day', label: 'Voice per day', hint: 'The voice minutes allowed in a day.', min: 1, max: 600, step: 1, unit: 'min' },
  { key: 'inactivityMinutes', id: 'voice-limit-quiet', label: 'End a quiet call after', hint: 'How long a call may stay quiet before it ends.', min: 1, max: 30, step: 1, unit: 'min' },
];

/** What voice is and what pays for it (the section's paragraph until the two-pane Settings, 2026-11-12; now a detail). */
const VOICE_ABOUT = 'Talk to Lattice Aspect with GPT-Live on your ChatGPT subscription: open teams, tasks and conversations, hear progress and blockers, and have changes prepared for you to confirm. The call is set up by the Codex CLI on its own ChatGPT sign-in, through Hermes Live Voice; there is no API key and no per-minute bill. Your plan’s voice allowance applies, and Lattice Aspect also enforces the limits below.';

export function VoiceSettings({ focus = false }: { focus?: boolean }) {
  const toast = useApp((s) => s.toast);
  const [status, setStatus] = useState<VoiceStatus | { error: string }>();
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    let live = true;
    voiceApi.status().then((s) => live && setStatus(s)).catch((e) => live && setStatus({ error: (e as Error).message }));
    return () => { live = false; };
  }, []);
  useEffect(() => { if (focus && status) ref.current?.scrollIntoView({ block: 'start' }); }, [focus, !!status]); // eslint-disable-line react-hooks/exhaustive-deps
  // the status answers before Windows has checked the saved Hermes key: read it again until that check has finished
  useEffect(() => {
    if (!status || 'error' in status || status.hermes.keyState !== 'checking') return;
    const timer = window.setTimeout(() => { voiceApi.status().then(setStatus).catch(() => undefined); }, 1500);
    return () => window.clearTimeout(timer);
  }, [status]);

  if (!status) return <section ref={ref} aria-label="Voice"><SetLabel>Voice</SetLabel><SetNote>Reading voice settings…</SetNote></section>;
  if ('error' in status) return <section ref={ref} aria-label="Voice"><SetLabel>Voice</SetLabel><SetNote tone="err">{status.error}</SetNote></section>;

  const run = async (fn: () => Promise<VoiceStatus>, ok?: string) => {
    setBusy(true);
    try {
      const next = await fn();
      setStatus(next);
      // the call control reads the same status
      useVoice.setState({ status: next });
      if (ok) toast(ok, 'ok');
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  const s = status.settings, worker = status.worker;

  // Settings › Remote and voice (2026-11-12): one row per choice, each a switch, a number or a list; the section's
  // paragraph is the first row's detail
  return (
    <section ref={ref} className="vc-settings" aria-label="Voice">
      <div className="vc-set-head">
        <SetLabel>Voice</SetLabel>
        <button type="button" className="btn sm ghost" onClick={() => { dock.open('voice', { setup: true }); }}><AudioLines size={13} aria-hidden /> Open Voice setup</button>
      </div>
      {status.simulation ? <div className="sw-banner">Practice mode (AGENTIC_OS_VOICE_SIMULATE=1): calls never leave this PC.</div> : null}
      {status.killSwitch ? <div className="sw-banner warn">Voice is turned off on this PC by the AGENTIC_OS_VOICE_LIVE=off setting.</div> : null}
      <SetGroup>
        <SetRow id="voice-show" name="Show voice calls" hint="The call control in the top bar and the Voice tool." detail={VOICE_ABOUT}>
          <Toggle label="Show voice calls" checked={s.enabled} disabled={busy} onChange={(on) => void run(() => voiceApi.settings({ enabled: on }))} />
        </SetRow>
        <SetRow
          name="Voice on this PC"
          hint={worker.ready ? 'Ready. Hermes Agent and Codex were found.' : worker.missing.join(' ')}
          detail={<>Sign in to the Codex CLI with ChatGPT once (<span className="mono">codex login</span>). If the sign-in is refused, the call ends with a message. It never falls back to an API key.</>}
          extra={worker.ready ? undefined : <VoiceDetails lines={worker.details} />}
        >
          {worker.ready ? <CircleCheck size={14} aria-hidden className="set-sign ok" /> : <>
            <button type="button" className="btn sm ghost" disabled={busy} onClick={() => void run(() => voiceApi.status())}>Check again</button>
            <CircleAlert size={14} aria-hidden className="set-sign warn" />
          </>}
        </SetRow>
        {LIMITS.map((l) => (
          <SetRow key={l.key} id={l.id} name={l.label} hint={l.hint}>
            <span className="set-range">
              <input className="set-num" type="number" aria-label={l.label} min={l.min} max={l.max} step={l.step} defaultValue={s.limits[l.key]} disabled={busy}
                onBlur={(e) => {
                  const n = Number(e.target.value);
                  if (!Number.isFinite(n) || n === s.limits[l.key]) return;
                  void run(() => voiceApi.settings({ limits: { [l.key]: n } }));
                }} />
              <em className="set-unit">{l.unit}</em>
            </span>
          </SetRow>
        ))}
        <SetRow id="voice-voice" name="Voice" hint="The voice the call speaks with.">
          <select aria-label="Voice" value={s.voice} disabled={busy} onChange={(e) => void run(() => voiceApi.settings({ voice: e.target.value }))}>
            {LIVE_VOICES.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </SetRow>
        <SetRow
          id="voice-confirm"
          name="A spoken “yes” may confirm"
          hint="Tasks, messages, stopping or pausing. Creating teams and starting runs always need the screen."
          detail="Creating or starting tasks, messages to agents and teams, stopping a reply, pausing or resuming a run. Creating teams and starting runs always need the screen."
        >
          <Toggle label="A spoken “yes” may confirm" checked={s.spokenConfirm} disabled={busy} onChange={(on) => void run(() => voiceApi.settings({ spokenConfirm: on }))} />
        </SetRow>
        <SetRow id="voice-devices" name="Paired devices can start calls" hint="Through remote access. Revoking the device ends its call.">
          <Toggle label="Paired devices can start calls" checked={s.remoteDevices} disabled={busy} onChange={(on) => void run(() => voiceApi.settings({ remoteDevices: on }))} />
        </SetRow>
        <SetRow name="Used today" hint={`${clock(status.usage.today.seconds)} (${status.usage.today.calls} call${status.usage.today.calls === 1 ? '' : 's'}). The plan’s own allowance is not visible to Lattice Aspect.`} />
      </SetGroup>

      <VoiceTalkSettings />

      {hermesShown(status) ? <HermesSection status={status} busy={busy} run={run} /> : null}
    </section>
  );
}

/** Hermes' own fields show once Hermes Agent is on this PC, or while a key is saved for it (it can be removed there). Hiding
 * them changes nothing that is saved. */
export const hermesShown = (s: Pick<VoiceStatus, 'worker' | 'hermes'>): boolean => s.worker.hermes !== false || s.hermes.keyState !== 'none';

/**
 * Hermes for the voice (Tier 1, 2026-11-02): requests Agentic OS's own commands do not cover go to the owner’s Hermes voice
 * profile through its api-server on this PC. The key is sent once and kept with DPAPI; it is never shown again. What
 * Hermes can do is read from Hermes on request, never assumed. The key has three states (2026-11-17): none, saved
 * (it decrypts for this Windows user) and unreadable (saved before a Windows reinstall: enter it again), and is shown as
 * checking until the service's start check has decrypted it; Check Hermes
 * reports a key Hermes refuses as exactly that.
 */
const KEY_HINT: Record<VoiceStatus['hermes']['keyState'], string> = {
  none: 'No key saved. Use the key Hermes shows for its voice profile.',
  checking: 'A key is saved; Windows is still checking that it can be read.',
  saved: 'A key is saved; enter a new one to replace it.',
  unreadable: 'A key is saved but can’t be read: enter it again.',
};
const KEY_PLACEHOLDER: Record<VoiceStatus['hermes']['keyState'], string> = {
  none: 'The voice profile’s key',
  checking: 'Checking the saved key…',
  saved: 'Key saved (enter a new one to replace it)',
  unreadable: 'Enter the key again',
};

function HermesSection({ status, busy, run }: { status: VoiceStatus; busy: boolean; run: (fn: () => Promise<VoiceStatus>, ok?: string) => Promise<void> }) {
  const h = status.hermes;
  const [key, setKey] = useState('');
  const [url, setUrl] = useState(h.url);
  const [profile, setProfile] = useState(h.profile);
  const [caps, setCaps] = useState<VoiceHermesCapabilities | { error: string }>();
  const check = () => { setCaps(undefined); voiceApi.hermesCapabilities().then(setCaps).catch((e) => setCaps({ error: (e as Error).message })); };
  return (
    <div className="vc-hermes">
      <SetLabel>Hermes</SetLabel>
      <SetGroup>
        <SetRow
          id="voice-hermes"
          name="Hermes address"
          hint={<>Anything Lattice Aspect can’t do itself goes to Hermes’s <code>{h.profile}</code> profile at {h.url}.</>}
          detail="Hermes asks for approval during the call. Yes allows it once. No, or silence, refuses it."
          extra={
            <div className="set-fields">
              <input aria-label="Hermes address" value={url} disabled={busy} onChange={(e) => setUrl(e.target.value)} />
              <input aria-label="Hermes profile" value={profile} disabled={busy} onChange={(e) => setProfile(e.target.value)} />
              <button type="button" className="btn sm" disabled={busy || (url === h.url && profile === h.profile)} onClick={() => void run(() => voiceApi.settings({ hermes: { url: url.trim(), profile: profile.trim() } }), 'Hermes address saved.')}>Save</button>
            </div>
          }
        />
        <SetRow
          id="voice-hermes-key"
          name="Hermes key"
          hint={KEY_HINT[h.keyState]}
          extra={
            <>
              <div className="set-fields">
                <input type="password" autoComplete="off" aria-label="Hermes key" placeholder={KEY_PLACEHOLDER[h.keyState]} value={key} disabled={busy} onChange={(e) => setKey(e.target.value)} />
                <button type="button" className="btn sm" disabled={busy || key.trim().length < 8} onClick={() => void run(() => voiceApi.hermesKey(key.trim()), 'Hermes key saved.').then(() => setKey(''))}>Save key</button>
                {h.keyState !== 'none' ? <button type="button" className="btn sm ghost" disabled={busy} onClick={() => void run(() => voiceApi.clearHermesKey(), 'Hermes key removed.')}>Remove</button> : null}
                <button type="button" className="btn sm ghost" disabled={busy || h.keyState === 'none'} onClick={check}>Check Hermes</button>
              </div>
              {h.keyState === 'unreadable' ? <SetNote tone="warn">{h.keyNote ?? 'Enter it again.'}</SetNote> : null}
              {caps ? 'error' in caps || !caps.ok
                ? <SetNote tone="err">{'error' in caps ? caps.error : caps.error ?? 'Hermes did not answer.'}</SetNote>
                : <SetNote>Hermes answered. Toolsets: {caps.toolsets.join(', ') || 'none reported'}. Skills: {caps.skills.length}. {caps.capabilities.length ? `Capabilities: ${caps.capabilities.slice(0, 12).join(', ')}.` : ''}</SetNote>
                : null}
            </>
          }
        />
      </SetGroup>
    </div>
  );
}
