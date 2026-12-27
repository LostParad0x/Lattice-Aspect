import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { CircleAlert, Hand, Info, Mic, MicOff, MonitorUp, Phone, PhoneOff, Radio, ScreenShareOff, SlidersHorizontal, Square, Video, VideoOff, Volume2, X } from 'lucide-react';
import { CALL_CHOICES, CALL_CHOICE_AVAILABLE, CALL_LIMITS, type CallChoice, type CallParticipant, type CallSettingsView, type CallView } from '@shared/collab/call';
import type { PanelProps } from '../../panels/types';
import { ApiError } from '../../api';
import { Modal } from '../../components/ui';
import { useShared } from '../../queries/shared';
import { subscribeCollab } from '../../queries/live';
import { projectsQuery } from '../data';
import { shortId } from '../words';
import { callApi, captureBridge, type CaptureSource } from './api';
import { DIAG_TITLES, QUALITY_WORDS, captureProblem, outputWords, peerWords, signallingWords, CAMERAS_SHOWN, type Diag, type DiagKind } from './health';
import { IDLE, captureOf, captureWords, micLive, reduceCall, wantedCaptures, type CallState } from './machine';
import { CallRecorder, canChooseOutput, listDevices, openCamera, openMicrophone, openScreen, routeAudio, type DeviceLists } from './media';
import { Mesh, type LinkStatus, type RemoteMedia } from './mesh';
import { CallOrb, Pill, Popover, Round, Switch, useMeter, useSize, useSpeaking } from './parts';
import './call.css';

/**
 * The shared call (Shared projects package 6A, docs/collab/progress/6A.md): voice, camera and screen sharing for the people
 * of one shared project, peer to peer. The service and the engines carry only who is in the call and the signals between
 * pages; media goes device to device (mesh.ts) through the STUN and TURN servers this PC's settings name.
 *
 * The call is the stage: the people fill it as a grid that adapts to how many there are and to the panel's size, a shared
 * screen takes the large area with the people in a strip under it, and a person without camera is their identity orb, lit
 * while they speak (the Voice panel's language). One call bar is docked at the bottom of the stage; everything that is not
 * the call itself (what it is, who records, the room's choices, devices, diagnostics, call servers) is in the details
 * drawer or a popover opened from the bar.
 *
 * Opening the panel captures nothing. Joining opens the microphone (or nothing, to listen only); the camera and a screen
 * share start only when the person turns them on, and a bar at the top says what is captured for as long as anything is,
 * with a button that stops it all at once. A reconnect keeps what the person chose: a camera or screen they stopped stays
 * stopped (machine.ts). Leaving, being taken out of the call, or closing the panel stops every capture. The room's choices
 * this build cannot carry out stay off and say why. This call is the project's; it never reaches the private Voice
 * conversation.
 */

type Params = { projectId?: string };
type Problem = { code: string | null; message: string } | null;

const errorOf = (e: unknown): Problem => (e instanceof ApiError ? { code: e.code ?? null, message: e.message } : { code: null, message: e instanceof Error ? e.message : 'Something went wrong.' });
const who = (p: { label: string; deviceLabel: string | null; personId: string }) => p.label || shortId(p.personId);

export default function CallPanel({ params, setParams, visible, setTitle }: PanelProps<Params>) {
  const { data: answer, error } = useShared(projectsQuery, visible);
  const projects = answer?.projects ?? [];
  const projectId = params.projectId && projects.some((p) => p.projectId === params.projectId) ? params.projectId : null;
  const project = projects.find((p) => p.projectId === projectId) ?? null;
  useEffect(() => { setTitle(project ? `Call · ${project.name ?? shortId(project.projectId)}` : 'Shared call'); }, [project, setTitle]);
  const options = [{ value: '', label: 'Choose a shared project…' }, ...projects.filter((p) => !p.ended).map((p) => ({ value: p.projectId, label: p.name ?? shortId(p.projectId) }))];
  return <div className="call" aria-label="Shared call">
    {projectId && project ? <CallRoom key={projectId} projectId={projectId} canChoose={project.memberRole === 'owner' || project.memberRole === 'maintainer'} visible={visible}
      picker={<Pill label="Project" value={projectId} onChange={(v) => setParams({ projectId: v || undefined })} options={options} />} />
      : <div className="call-room">
        <div className="call-head"><h3><Phone size={14} aria-hidden /> Shared call</h3><span className="grow" /><Pill label="Project" value="" onChange={(v) => setParams({ projectId: v || undefined })} options={options} /></div>
        <div className="call-stage">
          <div className="call-hero">
            <div className="call-hero-orb" aria-hidden><Phone size={34} /></div>
            <h2>{projects.length ? 'Choose a project to call' : 'No shared project yet'}</h2>
            <p>{error && !answer ? error : projects.length ? 'Pick the shared project whose people you want to talk with. Opening a call records nothing. Joining asks for your microphone only.' : 'Share or join a project in Shared projects, then talk with its people here.'}</p>
          </div>
        </div>
      </div>}
  </div>;
}

// ---------------------------------------------------------------- one project's call

function CallRoom({ projectId, canChoose, visible, picker: projectPicker }: { projectId: string; canChoose: boolean; visible: boolean; picker: ReactNode }) {
  const [state, dispatch] = useReducer(reduceCall, IDLE);
  const stateRef = useRef<CallState>(state);
  stateRef.current = state;
  const [view, setView] = useState<CallView | null>(null);
  const [problem, setProblem] = useState<Problem>(null);
  const [devices, setDevices] = useState<DeviceLists>({ microphones: [], cameras: [], speakers: [] });
  const [micId, setMicId] = useState<string | null>(null);
  const [cameraId, setCameraId] = useState<string | null>(null);
  const [speaker, setSpeaker] = useState<string | null>(null);
  const [volume, setVolume] = useState(0.9);
  const [diags, setDiags] = useState<Partial<Record<DiagKind, Diag>>>({});
  const [media, setMedia] = useState<Record<string, RemoteMedia>>({});
  const [links, setLinks] = useState<Record<string, LinkStatus>>({});
  const [hidden, setHidden] = useState<Record<string, boolean>>({});
  const [picker, setPicker] = useState<CaptureSource[] | null>(null);
  const [saved, setSaved] = useState<{ url: string; at: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const local = useRef<{ mic: MediaStreamTrack | null; camera: MediaStreamTrack | null; screen: MediaStreamTrack | null }>({ mic: null, camera: null, screen: null });
  const [localTick, setLocalTick] = useState(0);
  const mesh = useRef<Mesh | null>(null);
  const recorder = useRef<CallRecorder | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const page = state.page;

  const diag = useCallback((d: Diag) => setDiags((x) => ({ ...x, [d.kind]: d })), []);
  const readView = useCallback(async () => {
    try { const v = await callApi.view(projectId); setView(v); setDiags((x) => ({ ...x, signalling: signallingWords(null, null) })); return v; }
    catch (e) { const p = errorOf(e); diag(signallingWords(p?.code, p?.message)); return null; }
  }, [projectId, diag]);

  // the call as the engine has it: on open, when the live stream says the project changed, and every 15 s
  useEffect(() => {
    void readView();
    const off = subscribeCollab((c) => { if (c.p === projectId) void readView(); });
    const t = setInterval(() => { void readView(); }, 15_000);
    return () => { off(); clearInterval(t); };
  }, [projectId, readView]);

  useEffect(() => { void listDevices().then(setDevices); const on = () => void listDevices().then(setDevices); navigator.mediaDevices?.addEventListener?.('devicechange', on); return () => navigator.mediaDevices?.removeEventListener?.('devicechange', on); }, []);

  // ---------------------------------------------------------------- local captures follow the state, never the other way

  const want = wantedCaptures(state);
  const stopTrack = useCallback((k: 'mic' | 'camera' | 'screen') => { const t = local.current[k]; if (t) { t.onended = null; t.stop(); local.current[k] = null; setLocalTick((n) => n + 1); } }, []);
  // a changed device: the open track goes first, and the effects below open the chosen one
  useEffect(() => { stopTrack('mic'); }, [micId, stopTrack]);
  useEffect(() => { stopTrack('camera'); }, [cameraId, stopTrack]);
  const syncTrack = useCallback(async (k: 'mic' | 'camera' | 'screen', on: boolean, open: () => Promise<MediaStreamTrack>, what: 'microphone' | 'camera' | 'screen') => {
    if (!on) { stopTrack(k); return; }
    if (local.current[k]) return;
    try {
      const track = await open();
      // the person may have turned it off while it was opening
      if (!wantedCaptures(stateRef.current)[k]) { track.stop(); return; }
      track.onended = () => { local.current[k] = null; setLocalTick((n) => n + 1); dispatch({ t: 'capture-ended', what: k }); };
      local.current[k] = track;
      setLocalTick((n) => n + 1);
      setDiags((x) => ({ ...x, capture: { kind: 'capture', state: 'ok', words: 'Working.' } }));
      if (k === 'mic') void listDevices().then(setDevices);
    } catch (e) {
      diag(captureProblem(e, what));
      dispatch({ t: 'capture-ended', what: k });
    }
  }, [diag, stopTrack]);
  useEffect(() => { void syncTrack('mic', want.mic, () => openMicrophone(micId), 'microphone'); }, [want.mic, micId, syncTrack]);
  useEffect(() => { void syncTrack('camera', want.camera, () => openCamera(cameraId), 'camera'); }, [want.camera, cameraId, syncTrack]);
  useEffect(() => { void syncTrack('screen', want.screen, openScreen, 'screen'); }, [want.screen, syncTrack]);
  // mute and push-to-talk act on the microphone's track itself, so nothing is sent while muted
  const live = micLive(state.intent);
  useEffect(() => { if (local.current.mic) local.current.mic.enabled = live; }, [live, localTick]);
  useEffect(() => { mesh.current?.setLocal({ ...local.current }); }, [localTick]);

  // ---------------------------------------------------------------- the call's lifecycle

  const join = async (mic: 'on' | 'muted' | 'off') => {
    setProblem(null);
    dispatch({ t: 'join', mic });
    try {
      const r = await callApi.join(projectId, captureOf({ ...stateRef.current, intent: { ...stateRef.current.intent, mic, camera: false, screen: false, recording: false } }));
      setView(r.view);
      dispatch({ t: 'joined', page: r.page });
    } catch (e) { const p = errorOf(e)!; setProblem(p); dispatch({ t: 'join-failed', note: p.message }); diag(signallingWords(p.code, p.message)); }
  };
  const leave = async () => {
    const pg = stateRef.current.page;
    dispatch({ t: 'leave' });
    if (pg) { try { const r = await callApi.leave(projectId, pg); setView(r.view); } catch { void readView(); } }
  };

  // the mesh exists while this page holds the call (the join's answer set the view, so this device's id is known)
  const viewRef = useRef<CallView | null>(view);
  viewRef.current = view;
  useEffect(() => {
    const selfId = viewRef.current?.self;
    if (!page || !selfId) return;
    const m = new Mesh({
      self: selfId,
      send: (s) => callApi.signal(projectId, page, s).catch((e) => { const p = errorOf(e); diag(signallingWords(p?.code, p?.message)); }),
      iceServers: async () => { const r = await callApi.ice(projectId); return r.iceServers as RTCIceServer[]; },
      onMedia: (d, m2) => setMedia((x) => { const n = { ...x }; if (m2) n[d] = m2; else delete n[d]; return n; }),
      onStatus: (d, s) => setLinks((x) => { const n = { ...x }; if (s) n[d] = s; else delete n[d]; return n; }),
      participants: () => viewRef.current?.participants.length ?? 1,
    });
    mesh.current = m;
    m.setLocal({ ...local.current });
    return () => { m.close(); mesh.current = null; setMedia({}); setLinks({}); };
  }, [page, projectId, diag]);
  // the mesh follows the roster: a connection to each participant, none to anyone who left
  useEffect(() => {
    const m = mesh.current;
    if (m && view?.joined) void m.reconcile(view.participants.map((p) => p.deviceId));
  }, [view, page]);

  // the page's events: signals for this page, departures, roster hints (a long poll; ends with the page's hold on the call)
  useEffect(() => {
    if (!page) return;
    const ctl = new AbortController();
    let after = 0, stop = false;
    void (async () => {
      while (!stop) {
        try {
          const r = await callApi.events(projectId, page, after, ctl.signal);
          if (r.replaced) { dispatch({ t: 'removed', reason: 'replaced' }); return; }
          if (r.resync) void readView();
          after = r.next;
          for (const e of r.events) {
            if (e.event === 'call-signal') await mesh.current?.onSignal(e.from, e.sid, e.type, e.sdp, e.candidate);
            else if (e.event === 'call-left') {
              if (e.deviceId === viewRef.current?.self) dispatch({ t: 'removed', reason: e.reason });
              else mesh.current?.drop(e.deviceId);
              void readView();
            } else if (e.event === 'call-change') void readView();
          }
        } catch (e) {
          if (ctl.signal.aborted) return;
          const p = errorOf(e); diag(signallingWords(p?.code ?? 'NOT_CONNECTED', p?.message));
          await new Promise((r) => setTimeout(r, 2_000));
        }
      }
    })();
    return () => { stop = true; ctl.abort(); };
  }, [page, projectId, readView, diag]);

  // the engine's link to the host: a reconnect is a phase, never a change of what is captured
  useEffect(() => {
    if (!view) return;
    if (state.phase === 'joined' && view.wanted && !view.joined) dispatch({ t: 'link-lost' });
    else if (state.phase === 'reconnecting' && view.joined) dispatch({ t: 'link-back' });
    else if ((state.phase === 'joined' || state.phase === 'reconnecting') && !view.wanted && view.refusal) dispatch({ t: 'removed', reason: 'access-removed', note: view.refusal.message });
    dispatch({ t: 'policy', recordingAllowed: view.choices.recording });
  }, [view, state.phase]);

  // what this device shows everyone, sent whenever it changes while in the call
  const capture = captureOf(state);
  const captureKey = JSON.stringify(capture);
  useEffect(() => {
    if (!page || state.phase !== 'joined') return;
    void callApi.capture(projectId, page, capture).then((r) => setView(r.view)).catch((e) => {
      const p = errorOf(e);
      setProblem(p);
      // refused (a second screen, recording not allowed): the page drops what the host would not take
      if (p?.code === 'SCREEN_BUSY') dispatch({ t: 'screen', on: false });
      if (p?.code === 'RECORDING_OFF') dispatch({ t: 'recording', on: false });
    });
  }, [captureKey, page, state.phase]); // eslint-disable-line react-hooks/exhaustive-deps

  // recording: this PC's own copy of the call's sound, while the room allows it
  useEffect(() => {
    if (want.recording && !recorder.current) { const r = new CallRecorder(); r.start(); recorder.current = r; }
    if (!want.recording && recorder.current) {
      const r = recorder.current; recorder.current = null;
      void r.stop().then((blob) => { if (blob) setSaved({ url: URL.createObjectURL(blob), at: Date.now() }); });
    }
    if (recorder.current) {
      recorder.current.feed('self', local.current.mic ? new MediaStream([local.current.mic]) : null);
      for (const [d, m] of Object.entries(media)) recorder.current.feed(d, m.audio);
    }
  }, [want.recording, media, localTick]);

  // closing the panel leaves the call and stops every capture (nothing is captured without its bar showing)
  useEffect(() => () => {
    const pg = stateRef.current.page;
    for (const k of ['mic', 'camera', 'screen'] as const) { const t = local.current[k]; if (t) { t.onended = null; t.stop(); } }
    void recorder.current?.stop();
    if (pg) void callApi.leave(projectId, pg).catch(() => undefined);
  }, [projectId]);

  // selective video: a camera this page does not show is not sent to it
  useEffect(() => {
    const m = mesh.current;
    if (!m || !view) return;
    const others = view.participants.filter((p) => p.deviceId !== view.self);
    others.forEach((p, i) => m.setWants(p.deviceId, { camera: !(hidden[p.deviceId] ?? i >= CAMERAS_SHOWN), screen: true }));
  }, [view, hidden, page]);

  // ---------------------------------------------------------------- push-to-talk: Space while the panel has focus, or the hold button
  const onKey = (e: ReactKeyboardEvent, down: boolean) => {
    if (!state.intent.pushToTalk || e.code !== 'Space') return;
    const t = e.target as HTMLElement;
    if (t.closest('input, textarea, select, [contenteditable="true"]')) return;
    e.preventDefault();
    if (down !== state.intent.held) dispatch({ t: 'hold', held: down });
  };

  const shareScreen = async () => {
    setProblem(null);
    const bridge = captureBridge();
    if (!bridge) { dispatch({ t: 'screen', on: true, name: null }); return; }
    const sources = await bridge.sources();
    if (!sources) { diag({ kind: 'capture', state: 'warn', words: 'Choosing a window or screen needs a click in this window.' }); return; }
    setPicker(sources);
  };
  const pick = async (s: CaptureSource) => {
    setPicker(null);
    if (await captureBridge()?.choose(s.id)) dispatch({ t: 'screen', on: true, name: s.name });
  };
  const stopAll = () => { dispatch({ t: 'camera', on: false }); dispatch({ t: 'screen', on: false }); dispatch({ t: 'recording', on: false }); dispatch({ t: 'mic', value: 'muted' }); };

  const setChoice = async (c: CallChoice, on: boolean) => {
    setBusy(true); setProblem(null);
    try { await callApi.choices(projectId, { [c]: on }); await readView(); } catch (e) { setProblem(errorOf(e)); } finally { setBusy(false); }
  };

  // diagnostics: the worst link speaks for the connection, any TURN refusal for TURN
  const linkList = Object.values(links);
  const worst = linkList.find((l) => l.state === 'failed') ?? linkList.find((l) => l.state === 'disconnected') ?? linkList.find((l) => l.state !== 'connected') ?? linkList[0];
  const pw = peerWords(worst?.state ?? 'closed', { turnConfigured: (view?.turn ?? 'none') !== 'none', turnErrors: linkList.reduce((n, l) => n + l.turnErrors, 0), relayed: linkList.some((l) => l.relayed) });
  const allDiags: Diag[] = [
    diags.capture ?? { kind: 'capture', state: 'idle', words: state.phase === 'idle' ? 'Nothing is captured until you join.' : 'Waiting for the microphone.' },
    state.phase === 'reconnecting' ? { kind: 'peer', state: 'warn', words: 'Reconnecting to the project’s host. Connections to the others come back once it answers.' }
      : linkList.length ? pw.peer : { kind: 'peer', state: 'idle', words: state.phase === 'joined' ? ((view?.participants.length ?? 0) > 1 ? 'Waiting for the others’ devices to answer.' : 'Waiting for others to join.') : 'Not in the call.' },
    pw.turn,
    diags.output ?? outputWords({ canChoose: canChooseOutput(), chosen: speaker }),
    diags.signalling ?? { kind: 'signalling', state: 'idle', words: 'Not asked yet.' },
  ];

  const inCall = state.phase === 'joined' || state.phase === 'reconnecting';
  const words = captureWords(state);
  const participants = view?.participants ?? [];
  const self = view?.self ?? null;
  const recorders = participants.filter((p) => p.capture.recording);
  const sharing = participants.find((p) => p.capture.screen) ?? null;
  const phaseWords = state.phase === 'idle' ? (participants.length ? `${participants.length} in the call` : 'No one is in the call') : state.phase === 'joining' ? 'Joining…' : state.phase === 'reconnecting' ? 'Reconnecting… your microphone, camera and screen stay as you set them' : state.phase === 'failed' ? 'Not joined' : 'In the call';

  const [drawer, setDrawer] = useState(false);
  const [barRef, barSize] = useSize<HTMLDivElement>();
  const [gridRef, gridSize] = useSize<HTMLDivElement>();
  const [pop, setPop] = useState<'volume' | 'devices' | null>(null);
  const closePop = useCallback(() => setPop(null), []);
  const statusTone = inCall ? (state.phase === 'reconnecting' ? 'warn' : 'live') : state.phase === 'joining' ? 'busy' : 'idle';
  const micStream = useMemo(() => (local.current.mic ? new MediaStream([local.current.mic]) : null), [localTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const deviceOptions = (list: MediaDeviceInfo[], what: string) => [{ value: '', label: 'Default' }, ...list.filter((d) => d.deviceId && d.deviceId !== 'default').map((d, i) => ({ value: d.deviceId, label: d.label || `${what} ${i + 1}` }))];
  const devicesBlock = <div className="call-devices">
    <Pill label="Microphone" value={micId ?? ''} onChange={(v) => setMicId(v || null)} options={deviceOptions(devices.microphones, 'Microphone')} />
    <Pill label="Camera" value={cameraId ?? ''} onChange={(v) => setCameraId(v || null)} options={deviceOptions(devices.cameras, 'Camera')} />
    {canChooseOutput() ? <Pill label="Speaker" value={speaker ?? ''} onChange={(v) => setSpeaker(v || null)} options={deviceOptions(devices.speakers, 'Speaker')} /> : <p className="call-quiet-line">Sound plays on Windows’ default speaker. This window can’t choose another.</p>}
    <p className="call-quiet-line">Echo cancellation, noise suppression and automatic gain are on. Device names appear once the microphone has been allowed.</p>
  </div>;

  // the stage: a shared screen takes the large area with the people in a strip; otherwise the people fill a grid
  const sharer = participants.find((p) => p.capture.screen) ?? null;
  const screenStream = sharer ? (sharer.deviceId === self ? (local.current.screen ? new MediaStream([local.current.screen]) : null) : media[sharer.deviceId]?.screen ?? null) : null;
  const n = participants.length;
  const cols = bestColumns(n, gridSize.w, gridSize.h);
  const tile = (p: CallParticipant, i: number, small: boolean) => <Tile key={p.deviceId} p={p} self={p.deviceId === self} media={p.deviceId === self ? null : media[p.deviceId] ?? null}
    localCamera={p.deviceId === self ? local.current.camera : null} localTick={localTick} micStream={p.deviceId === self ? micStream : null} selfLive={live}
    link={links[p.deviceId] ?? null} volume={volume} speaker={speaker} inCall={inCall} small={small} dim={!inCall}
    shown={!(hidden[p.deviceId] ?? (i >= CAMERAS_SHOWN))} onShown={(on) => setHidden((h) => ({ ...h, [p.deviceId]: !on }))}
    onOutputError={(e) => diag(outputWords({ canChoose: true, chosen: speaker, error: e }))} />;

  return <div ref={root} className="call-room" tabIndex={-1} onKeyDown={(e) => onKey(e, true)} onKeyUp={(e) => onKey(e, false)}>
    <div className="call-head">
      <h3><Phone size={14} aria-hidden /> Shared call</h3>
      <span className={`call-state t-${statusTone}`} role="status"><span className="call-state-dot" aria-hidden />{phaseWords}</span>
      <span className="grow" />
      {projectPicker}
    </div>
    {words.length ? <div className="call-capture" role="status" aria-live="polite">
      <Radio size={15} aria-hidden className="call-live" />
      <span className="grow"><b>Capturing now:</b> {words.join(' · ')}</span>
      {state.intent.camera ? <button type="button" className="call-chip-btn" onClick={() => dispatch({ t: 'camera', on: false })}><VideoOff size={13} aria-hidden /> Stop camera</button> : null}
      {state.intent.screen ? <button type="button" className="call-chip-btn" onClick={() => dispatch({ t: 'screen', on: false })}><ScreenShareOff size={13} aria-hidden /> Stop sharing</button> : null}
      {state.intent.recording ? <button type="button" className="call-chip-btn" onClick={() => dispatch({ t: 'recording', on: false })}><Square size={12} aria-hidden /> Stop recording</button> : null}
      <button type="button" className="call-chip-btn stop" onClick={stopAll}>Stop all</button>
    </div> : null}

    <div className={`call-stage${sharer && inCall ? ' with-screen' : ''}${!inCall ? ' waiting' : ''}`}>
      {(state.note || problem || (!inCall && view?.refusal) || (view?.link === 'offline' && view.role === 'replica')) ? <div className="call-notes">
        {state.note ? <p className="call-note" role="alert"><CircleAlert size={14} aria-hidden /> {state.note}</p> : null}
        {problem && problem.message !== state.note ? <p className="call-note" role="alert"><CircleAlert size={14} aria-hidden /> {problem.message}</p> : null}
        {!inCall && view?.refusal && !state.note ? <p className="call-note"><CircleAlert size={14} aria-hidden /> {view.refusal.message}</p> : null}
        {view?.link === 'offline' && view.role === 'replica' ? <p className="call-note">Not connected to the project’s host. Text and project work go on, and the call reconnects when it can.</p> : null}
      </div> : null}

      {n === 0 ? <div className="call-hero">
        <div className={`call-hero-orb${state.phase === 'reconnecting' ? ' wait' : ' idle'}`} aria-hidden><Phone size={34} /></div>
        <h2>{state.phase === 'reconnecting' ? 'Reconnecting to the project’s host' : state.phase === 'joining' ? 'Joining…' : 'No one is in the call yet'}</h2>
        <p>{state.phase === 'reconnecting' ? 'The others come back once the host answers. Your microphone, camera and screen stay exactly as you set them, and text and project work go on.' : 'Start it and the project’s people can join you. Joining asks for your microphone only. No camera is needed.'}</p>
      </div> : sharer && inCall ? <>
        <div className="call-screen">
          {screenStream ? <Video_ stream={screenStream} label={`${sharer.deviceId === self ? 'Your' : `${who(sharer)}’s`} shared screen`} muted fit="contain" />
            : <div className="call-screen-wait"><MonitorUp size={28} aria-hidden /><b>{sharer.deviceId === self ? 'You are sharing' : `${who(sharer)} is sharing a screen`}</b><span>{sharer.deviceId === self ? 'Starting your share…' : 'It appears here once their device connects.'}</span></div>}
          <span className="call-screen-cap"><MonitorUp size={13} aria-hidden /> {sharer.deviceId === self ? (state.intent.screenName ? `You share “${state.intent.screenName}”` : 'You share a screen') : `${who(sharer)} shares a screen`}</span>
        </div>
        <div className="call-strip">{participants.map((p, i) => tile(p, i, true))}</div>
      </> : <div ref={gridRef} className="call-grid" style={{ ['--cols' as string]: cols }}>{participants.map((p, i) => tile(p, i, false))}</div>}

      <div ref={barRef} className="call-bar" role="toolbar" aria-label="Call controls">
        {inCall ? <>
          <div className="call-bar-group">
            {state.intent.mic === 'off'
              ? <Round icon={<Mic size={20} />} label="Use mic" name="Use microphone" onClick={() => dispatch({ t: 'mic', value: 'on' })} />
              : state.intent.pushToTalk
                ? <Round icon={<Hand size={20} />} label={state.intent.held ? 'Talking' : 'Hold to talk'} name="Hold to talk (or Space)" on={state.intent.held} onDown={() => dispatch({ t: 'hold', held: true })} onUp={() => state.intent.held && dispatch({ t: 'hold', held: false })} />
                : <Round icon={state.intent.mic === 'on' ? <Mic size={20} /> : <MicOff size={20} />} label={state.intent.mic === 'on' ? 'Mute' : 'Unmute'} warn={state.intent.mic !== 'on'} pressed={state.intent.mic !== 'on'} onClick={() => dispatch({ t: 'mic', value: state.intent.mic === 'on' ? 'muted' : 'on' })} />}
            <Round icon={<Hand size={20} />} label="Push to talk" name="Push to talk" on={state.intent.pushToTalk} pressed={state.intent.pushToTalk} disabled={state.intent.mic === 'off'} onClick={() => dispatch({ t: 'push-to-talk', on: !state.intent.pushToTalk })} />
            <Round icon={state.intent.camera ? <VideoOff size={20} /> : <Video size={20} />} label={state.intent.camera ? 'Stop camera' : 'Camera'} name={state.intent.camera ? 'Stop camera' : 'Turn camera on'} on={state.intent.camera} pressed={state.intent.camera} disabled={state.phase !== 'joined'} onClick={() => dispatch({ t: 'camera', on: !state.intent.camera })} />
            <Round icon={state.intent.screen ? <ScreenShareOff size={20} /> : <MonitorUp size={20} />} label={state.intent.screen ? 'Stop share' : 'Share'} name={state.intent.screen ? 'Stop sharing' : 'Share a window or screen…'} on={state.intent.screen} pressed={state.intent.screen}
              disabled={state.phase !== 'joined' || (!!sharing && sharing.deviceId !== self)} title={sharing && sharing.deviceId !== self ? `${who(sharing)} is sharing a screen. One at a time.` : undefined}
              onClick={() => (state.intent.screen ? dispatch({ t: 'screen', on: false }) : void shareScreen())} />
            {view?.choices.recording ? <Round icon={<Radio size={20} />} label={state.intent.recording ? 'Stop rec.' : 'Record'} name={state.intent.recording ? 'Stop recording' : 'Record on this PC'} on={state.intent.recording} pressed={state.intent.recording} disabled={state.phase !== 'joined'} onClick={() => dispatch({ t: 'recording', on: !state.intent.recording })} /> : null}
          </div>
          <div className="call-bar-mid"><Round icon={<PhoneOff size={22} />} label="Leave" kind="end" onClick={() => void leave()} /></div>
        </> : <>
          <div className="call-bar-group" />
          <div className="call-bar-mid join">
            <Round icon={<Phone size={22} />} label={state.phase === 'joining' ? 'Joining…' : n ? 'Join' : 'Start the call'} name="Join" kind="start" disabled={state.phase === 'joining' || !view} onClick={() => void join('on')} />
            <Round icon={<Volume2 size={20} />} label="Listen only" name="Join to listen" disabled={state.phase === 'joining' || !view} onClick={() => void join('off')} />
          </div>
        </>}
        <div className="call-bar-group end">
          <div className="call-pop-anchor">
            <Round icon={<Volume2 size={20} />} label="Volume" on={pop === 'volume'} onClick={() => setPop(pop === 'volume' ? null : 'volume')} />
            <Popover open={pop === 'volume'} onClose={closePop} label="Speaker volume">
              <label className="call-volume"><Volume2 size={15} aria-hidden /><input type="range" min={0} max={1} step={0.05} value={volume} onChange={(e) => setVolume(Number(e.target.value))} aria-label="Speaker volume" style={{ ['--v' as string]: volume }} /><b>{Math.round(volume * 100)}%</b></label>
            </Popover>
          </div>
          <div className="call-pop-anchor">
            <Round icon={<SlidersHorizontal size={20} />} label="Devices" on={pop === 'devices'} onClick={() => setPop(pop === 'devices' ? null : 'devices')} />
            <Popover open={pop === 'devices'} onClose={closePop} label="Devices">{devicesBlock}</Popover>
          </div>
          <Round icon={<Info size={20} />} label="Details" name="Call details" on={drawer} pressed={drawer} onClick={() => setDrawer(!drawer)} />
        </div>
        {!inCall ? <p className="call-bar-hint">Joining asks for your microphone only. No camera is needed. Up to {CALL_LIMITS.participants} people and one shared screen.</p> : null}
      </div>
    </div>

    {drawer ? <aside className="call-drawer" aria-label="Call details" style={{ bottom: barSize.h + 48 }}>
      <div className="call-drawer-head"><h3>Call details</h3><button type="button" className="call-x" aria-label="Close the details" onClick={() => setDrawer(false)}><X size={16} /></button></div>
      <div className="call-drawer-body">
        <section className="call-card" aria-label="About this call">
          <h4>About this call</h4>
          <p>Up to {CALL_LIMITS.participants} people and one shared screen. Media goes device to device. The project’s host never carries it. Seeing someone’s screen or camera gives no control of their PC.</p>
        </section>
        <section className="call-card" aria-label="Who records or processes the call">
          <h4>Recording and processing</h4>
          {recorders.length ? <p className="call-rec"><Radio size={14} aria-hidden /> Recording now: {recorders.map((p) => (p.deviceId === self ? 'you' : who(p))).join(', ')}</p> : <p>No one is recording. Nothing in this call is sent to an agent or a provider, captioned or transcribed.</p>}
          {saved ? <p><a className="call-chip-btn" href={saved.url} download={`lattice-call-${new Date(saved.at).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.webm`}>Save your recording</a> <span className="call-quiet-line">It stays on this PC until you save it.</span></p> : null}
        </section>
        <section className="call-card" aria-label="The room's choices">
          <h4>The room’s choices</h4>
          <p className="call-quiet-line">Each is separate, applies to everyone in the call, and everyone sees it.{canChoose ? '' : ' Owners and maintainers set them.'}</p>
          {CALL_CHOICES.map((c) => {
            const meta = CALL_CHOICE_AVAILABLE[c], on = !!view?.choices[c], by = view?.choicesBy[c] ?? null;
            return <Switch key={c} checked={on} disabled={!meta.available || !canChoose || busy || !view} onChange={(v) => void setChoice(c, v)} label={meta.label}
              about={<>{meta.about}{by ? ` Set by ${by === view?.selfPerson ? 'you' : shortId(by)}.` : ''}</>} why={meta.unavailable} />;
          })}
        </section>
        <section className="call-card" aria-label="Devices"><h4>Devices</h4>{devicesBlock}</section>
        <section className="call-card" aria-label="Call diagnostics">
          <h4>Diagnostics</h4>
          <ul className="call-diags">{allDiags.map((d) => <li key={d.kind}><span className={`call-state-dot s-${d.state}`} aria-hidden /><span><b>{DIAG_TITLES[d.kind]}</b> <span className={`call-diag-word s-${d.state}`}>{d.state === 'ok' ? 'OK' : d.state === 'warn' ? 'Attention' : d.state === 'bad' ? 'Problem' : 'Idle'}</span><br /><span className="call-quiet-line">{d.words}</span></span></li>)}</ul>
          <p className="call-quiet-line">A call that fails leaves the project’s text and work untouched.</p>
        </section>
        <CallServers />
      </div>
    </aside> : null}

    {picker ? <SourcePicker sources={picker} onPick={(s) => void pick(s)} onCancel={() => setPicker(null)} /> : null}
    {!visible && inCall ? <span className="sr-only" role="status">The call goes on while this tab is hidden.</span> : null}
  </div>;
}

/** The columns that give each of n tiles the largest 16:9 picture in a w × h stage (1 to 4 columns). */
export function bestColumns(n: number, w: number, h: number): number {
  if (n <= 1) return 1;
  if (!w || !h) return n <= 4 ? 2 : n <= 6 ? 3 : 4;
  let best = 1, size = 0;
  for (let c = 1; c <= Math.min(n, 4); c++) {
    const rows = Math.ceil(n / c), s = Math.min(w / c, (h / rows) * (16 / 9));
    if (s > size + 1) { size = s; best = c; }
  }
  return best;
}

function Tile({ p, self, media, localCamera, localTick, micStream, selfLive, link, volume, speaker, inCall, small, dim, shown, onShown, onOutputError }: {
  p: CallParticipant; self: boolean; media: RemoteMedia | null; localCamera: MediaStreamTrack | null; localTick: number; micStream: MediaStream | null; selfLive: boolean;
  link: LinkStatus | null; volume: number; speaker: string | null; inCall: boolean; small: boolean; dim: boolean; shown: boolean; onShown: (on: boolean) => void; onOutputError: (e: unknown) => void;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const [box, size] = useSize<HTMLDivElement>();
  const camera = useMemo(() => (self ? (localCamera ? new MediaStream([localCamera]) : null) : shown ? media?.camera ?? null : null), [self, localCamera, media?.camera, shown, localTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const voice = self ? micStream : inCall ? media?.audio ?? null : null;
  const meter = useMeter(voice);
  const c = p.capture;
  const muted = c.audio !== 'on' || (self && !selfLive);
  const speaking = useSpeaking(meter, !muted && !!voice);
  useEffect(() => { if (!self && audio.current) routeAudio(audio.current, inCall ? media?.audio ?? null : null, { volume, speaker }).catch(onOutputError); }, [self, media?.audio, volume, speaker, inCall, onOutputError]);
  // the orb fits the tile's media area (its canvas is a little taller than wide, for the orb's reflection)
  const orb = Math.min(size.w * 0.62, size.h * 0.8, small ? 110 : 260);
  const state = speaking ? 'Speaking' : c.audio === 'on' && !muted ? 'Mic on' : c.audio === 'off' ? 'Listening only' : 'Muted';
  return <article className={`call-tile${small ? ' small' : ''}${speaking ? ' speaking' : ''}${muted ? ' muted' : ''}${dim ? ' dim' : ''}`} aria-label={`${self ? 'You' : who(p)}: ${state}`}>
    <div ref={box} className="call-tile-media">
      {camera ? <Video_ stream={camera} label={`${self ? 'Your' : `${who(p)}’s`} camera`} muted mirror={self} fit="cover" />
        : <div className="call-ident">{orb > 30 ? <CallOrb meter={meter} muted={muted} size={orb} dim={dim} /> : null}<span className="call-initial" style={{ fontSize: Math.max(14, orb * 0.22) }} aria-hidden>{(p.label || '?').slice(0, 1).toUpperCase()}</span></div>}
    </div>
    <div className="call-cap">
      <span className="call-cap-name"><b>{self ? 'You' : who(p)}</b>{p.deviceLabel && !small ? <span> · {p.deviceLabel}</span> : null}</span>
      <span className="call-cap-state">
        {muted ? <MicOff size={12} aria-hidden /> : <Mic size={12} aria-hidden />}{state}
        {c.camera ? <span className="call-tag"><Video size={11} aria-hidden /> Camera</span> : null}
        {c.screen ? <span className="call-tag"><MonitorUp size={11} aria-hidden /> Sharing</span> : null}
        {c.recording ? <span className="call-tag rec"><Radio size={11} aria-hidden /> Recording</span> : null}
      </span>
      {!self && link && !small ? <span className="call-cap-link">{link.state === 'connected' ? QUALITY_WORDS[link.quality] : link.state === 'failed' ? 'No connection' : 'Connecting…'}{link.relayed ? ' · through TURN' : ''}</span> : null}
    </div>
    {!self && c.camera && !small && inCall ? <button type="button" className="call-chip-btn call-show" onClick={() => onShown(!shown)}>{shown ? 'Hide camera' : 'Show camera'}</button> : null}
    {!self ? <audio ref={audio} autoPlay /> : null}
  </article>;
}

function Video_({ stream, label, muted, mirror, fit }: { stream: MediaStream; label: string; muted?: boolean; mirror?: boolean; fit: 'cover' | 'contain' }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => { if (ref.current && ref.current.srcObject !== stream) { ref.current.srcObject = stream; void ref.current.play().catch(() => undefined); } }, [stream]);
  return <video ref={ref} className={`call-video f-${fit}${mirror ? ' mirror' : ''}`} aria-label={label} muted={muted} playsInline autoPlay />;
}

function SourcePicker({ sources, onPick, onCancel }: { sources: CaptureSource[]; onPick: (s: CaptureSource) => void; onCancel: () => void }) {
  const screens = sources.filter((s) => s.kind === 'screen'), windows = sources.filter((s) => s.kind === 'window');
  return <Modal title="Choose a window or screen to share" size="wide" onClose={onCancel} footer={<button type="button" className="btn sm" onClick={onCancel}>Cancel</button>}>
    <div className="call-picker-box">
      <p className="call-quiet-line">Only what you pick is shared, and only until you stop. Everyone in the call sees it.</p>
      {[['Screens', screens], ['Windows', windows]].map(([title, list]) => (list as CaptureSource[]).length ? <div key={title as string}>
        <h5>{title as string}</h5>
        <div className="call-sources">{(list as CaptureSource[]).map((s) => <button key={s.id} type="button" className="call-source" onClick={() => onPick(s)}>
          {s.thumbnail ? <img src={s.thumbnail} alt="" /> : <span className="call-source-blank" aria-hidden />}
          <span title={s.name}>{s.name}</span>
        </button>)}</div>
      </div> : null)}
      {!sources.length ? <p>No window or screen was offered.</p> : null}
    </div>
  </Modal>;
}

// ---------------------------------------------------------------- this PC's call servers (STUN and TURN)

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="call-field"><span>{label}</span>{children}</label>;
}

function CallServers() {
  const [view, setView] = useState<CallSettingsView | null>(null);
  const [draft, setDraft] = useState({ stun: '', turn: '', ttl: '600', offer: false });
  const [secret, setSecret] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const load = useCallback(async () => {
    try { const v = await callApi.settings(); setView(v); setDraft({ stun: v.stunUrls.join('\n'), turn: v.turnUrls.join('\n'), ttl: String(v.ttlSeconds), offer: v.offerToMembers }); } catch (e) { setProblem(errorOf(e)?.message ?? null); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const lines = (s: string) => s.split(/\s+/).map((x) => x.trim()).filter(Boolean);
  const save = async () => {
    setProblem(null); setSaved(false);
    try { setView(await callApi.saveSettings({ stunUrls: lines(draft.stun), turnUrls: lines(draft.turn), ttlSeconds: Number(draft.ttl), offerToMembers: draft.offer })); setSaved(true); } catch (e) { setProblem(errorOf(e)?.message ?? null); }
  };
  const keep = async (value: string | null) => {
    setProblem(null);
    try { setView(await callApi.setSecret(value)); } catch (e) { setProblem(errorOf(e)?.message ?? null); }
  };
  return <section className="call-card call-servers" aria-label="Call servers">
    <h4>Call servers on this PC (STUN and TURN)</h4>
    <p className="call-quiet-line">Nothing is contacted for a call unless a server is named here. On one network, calls need none. Across the internet, a STUN server finds a direct route and a TURN server relays media when no direct route works (the relay’s Compose file includes one).</p>
    <form onSubmit={(e) => { e.preventDefault(); void save(); }} aria-label="Call servers form">
      <Field label="STUN servers (one per line)"><textarea className="call-input" rows={2} spellCheck={false} placeholder="stun:stun.example.org:3478" value={draft.stun} onChange={(e) => setDraft({ ...draft, stun: e.target.value })} /></Field>
      <Field label="Your TURN server (one address per line)"><textarea className="call-input" rows={2} spellCheck={false} placeholder="turn:turn.example.org:3478" value={draft.turn} onChange={(e) => setDraft({ ...draft, turn: e.target.value })} /></Field>
      <Field label="Each credential lasts (seconds)"><input className="call-input short" inputMode="numeric" value={draft.ttl} onChange={(e) => setDraft({ ...draft, ttl: e.target.value })} /></Field>
      <Switch checked={draft.offer} onChange={(on) => setDraft({ ...draft, offer: on })} label="Offer it to the members of projects this PC hosts" about="Members who may take part in a call get short-lived credentials made from your secret. The secret never leaves this PC." />
      <div className="call-row"><button type="submit" className="call-chip-btn primary">Save servers</button>{saved ? <span className="call-ok" role="status">Saved.</span> : null}</div>
    </form>
    <form onSubmit={(e) => { e.preventDefault(); if (secret.trim()) { const v = secret.trim(); setSecret(''); void keep(v); } }} aria-label="TURN shared secret">
      <p>Shared secret: <b>{view?.secret === 'set' ? 'set' : view?.secret === 'unreadable' ? 'cannot be read on this PC' : view?.secret === 'checking' ? 'being checked' : 'not set'}</b>{view?.note ? <span className="call-quiet-line"> · {view.note}</span> : null}</p>
      <Field label={`${view?.secret === 'set' ? 'Replace the secret' : 'Set the secret'} (coturn’s static-auth-secret)`}><input className="call-input" type="password" autoComplete="off" spellCheck={false} value={secret} onChange={(e) => setSecret(e.target.value)} /></Field>
      <div className="call-row"><button type="submit" className="call-chip-btn" disabled={!secret.trim()}>Keep the secret</button>{view?.secret === 'set' ? <button type="button" className="call-chip-btn" onClick={() => void keep(null)}>Remove it</button> : null}</div>
    </form>
    {problem ? <p className="call-note" role="alert">{problem}</p> : null}
  </section>;
}
