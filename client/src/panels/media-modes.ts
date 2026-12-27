import type { ReactNode } from 'react';
import { startableProfile, type MediaProfileView, type MediaReport } from '@shared/local-media';
import type { StudioValues } from '@shared/local-media-recipes';

/**
 * Image and video's two modes (the owner, 2026-11-22), the Setup
 * door they share, and what the Advanced Workflow Editor decides before it draws anything (docs/LOCAL-MEDIA.md, "Two
 * modes"). Pure: the panel and its tests use the same functions.
 *  - Creative Studio: the no-nodes interface (CreativeStudio.tsx), mounted through one import in LocalMedia.tsx (the seam);
 *    it takes StudioProps.
 *  - Advanced Workflow Editor: ComfyUI's own complete page, the one the app started, inside the panel (WorkflowEditor.tsx).
 *  - Setup: the ComfyUI and Servers tabs (installs, profiles, the memory guard) and Your own workflows (the Generate tab: a
 *    workflow the owner exported in API format), behind a door both modes share.
 * Workflows move between the two (2026-11-23): the editor's Add to Creative Studio makes the workflow just run there a model
 * of the Studio (AddToStudio.tsx), and a Studio result's Open in the editor switches back (StudioProps.onEditor).
 */

export type MediaMode = 'studio' | 'editor';
export const MEDIA_MODES: ReadonlyArray<{ id: MediaMode; label: string }> = [{ id: 'studio', label: 'Creative Studio' }, { id: 'editor', label: 'Advanced Workflow Editor' }];
/** Setup's tabs. 'generate' is the Generate tab of before the modes, now named Your own workflows (a quiet third entry). */
export type SetupTab = 'comfyui' | 'servers' | 'generate';
export const SETUP_TABS: ReadonlyArray<{ id: SetupTab; label: string }> = [{ id: 'comfyui', label: 'ComfyUI' }, { id: 'servers', label: 'Servers' }, { id: 'generate', label: 'Your own workflows' }];

/** The panel's own parameters. A workspace saved on the Generate tab opens Creative Studio, with Setup on Your own workflows. */
export type MediaParams = { mediaMode?: MediaMode; mediaTab?: SetupTab; editorProfile?: string };
export const modeOf = (p: MediaParams): MediaMode => p.mediaMode ?? 'studio';
export const setupTabOf = (p: MediaParams): SetupTab => (p.mediaTab === 'servers' || p.mediaTab === 'generate' ? p.mediaTab : 'comfyui');

/**
 * What Creative Studio is given (the seam's contract). The Studio reads its own report (GET /api/local-media/studio) and
 * its Create starts ComfyUI on the service when none runs; the panel gives it only where Setup is and a way to hear that
 * something changed.
 */
export interface StudioProps {
  /** Whether Creative Studio is shown: it reads nothing while it is not. */
  visible: boolean;
  /** Opens Setup on its ComfyUI tab, where ComfyUI is added. */
  onSetup?: () => void;
  /** Opens Setup on its Servers tab, where ComfyUI is stopped and its log read. */
  onServers?: () => void;
  /** After Create, Cancel or Remove: the panel reads its own report again (a ComfyUI Create started is the editor's too). */
  onChange?: () => void;
  /** What the Studio shows while no ComfyUI is set up (2026-11-23): the panel's find card (MediaFind.tsx), which finds an
   * install on this PC or offers to download one. */
  noComfy?: ReactNode;
  /** Changes when ComfyUI was added from outside the Studio (Use this one, an install): the Studio reads its report again. */
  refresh?: number;
  /** The line after an install ended or Use this one added one (MediaFind.tsx, FindNotice), shown above the stage. */
  notice?: ReactNode;
  /** Create was pressed: the panel puts that line away. */
  onPress?: () => void;
  /** Open in the editor, on a result (2026-11-23): switches to the Advanced Workflow Editor, starting ComfyUI if none of ours
   * runs. The exact graph cannot be loaded into ComfyUI's page from here (it is another origin); the button's hint says so. */
  onEditor?: () => void;
  /** A model to pick when the Studio is shown (after the editor's Add to Creative Studio): its id, and a count that changes
   * each time it is asked for. */
  pick?: { recipe: string; n: number };
  /** The form filled in from outside (a Creative Studio result card, Phase 2): see StudioDraftRequest. It starts nothing. */
  draft?: StudioDraftRequest;
}

/**
 * The Studio's form filled in from outside, starting nothing (Phase 2, 2026-11-25: a Creative Studio result card's Use these
 * settings again and Start from this picture). recipe and values: the run's model and settings, with its starting picture
 * when it had one (reused, as the Studio's own Use these settings again does); start: a picture of a run as the starting
 * picture of the picture model. n changes each time one is asked for; the Studio applies each once its model is listed.
 */
export type StudioDraftRequest =
  | { n: number; recipe: string; values: StudioValues; picture?: { reuse: string; url: string; strength: number } }
  | { n: number; start: { result: string; index: number; url: string } };
type DraftAsk = { recipe: string; values: StudioValues; picture?: { reuse: string; url: string; strength: number } } | { start: { result: string; index: number; url: string } };
let pendingDraft: StudioDraftRequest | undefined;
const draftListeners = new Set<() => void>();
/** The one draft waiting for Creative Studio (this page's memory only, never saved): a card asks, the panel shows the Studio
 * with it. */
export const studioDrafts = {
  ask(draft: DraftAsk): StudioDraftRequest { pendingDraft = { ...draft, n: (pendingDraft?.n ?? 0) + 1 } as StudioDraftRequest; for (const fn of [...draftListeners]) fn(); return pendingDraft; },
  current: (): StudioDraftRequest | undefined => pendingDraft,
  subscribe(fn: () => void) { draftListeners.add(fn); return () => { draftListeners.delete(fn); }; },
};

// ------------------------------------------------------------------------------------------------ the editor

/**
 * How ComfyUI's page is shown, by the kind of window:
 *  - native: the desktop app. Its window refuses every frame inside the page (desktop/main.ts, will-frame-navigate), so
 *    the page is the Browser panel's mechanism: a view of its own, in the Browser panel's isolated session, laid over the
 *    editor's area.
 *  - frame: a browser tab on the PC (127.0.0.1 or localhost): an iframe of the ComfyUI on 127.0.0.1, which the local
 *    listener's policy allows (server/app.ts LOCAL_PAGE_CSP).
 *  - away: through the remote door, where 127.0.0.1 is the device's own address: it cannot be shown.
 */
export type EditorEmbed = 'native' | 'frame' | 'away';
export function editorEmbed(env: { desktop: boolean; hostname: string }): EditorEmbed {
  if (env.desktop) return 'native';
  return /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(env.hostname) ? 'frame' : 'away';
}

/**
 * The frame's sandbox: everything ComfyUI's page does in a browser (scripts, its own origin and storage, forms, pop-ups that
 * open as ordinary pages, downloads, alert and confirm, pointer lock), and nothing of the tab it sits in: it cannot navigate
 * the app's own page away (no allow-top-navigation).
 */
export const FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals allow-pointer-lock';
/** What the frame may use beyond that: the clipboard (copying and pasting through its own buttons) and full screen. */
export const FRAME_ALLOW = 'clipboard-read; clipboard-write; fullscreen';

/** The native view's id for a panel (the Browser panel's ids: letters, digits, - and _, at most 80). */
export const nativeViewId = (panelId: string): string => `cf-${panelId}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80);

export type EditorState =
  | { kind: 'reading' }
  | { kind: 'none' }
  | { kind: 'ready'; start?: MediaProfileView; last?: MediaProfileView }
  | { kind: 'starting' | 'running' | 'restarting' | 'stopping'; view: MediaProfileView };

/**
 * What the editor shows for a report: ComfyUI's page while a profile runs (the chosen one first) or restarts as it asked
 * (its page stays open); a start under way; the one-press card when installs are known but nothing runs (`start` is the
 * profile the press starts, none when it makes one; `last` the chosen profile when its last start failed or the memory
 * guard ended it); a sentence and the Setup door when no ComfyUI is added.
 */
export function editorState(report: MediaReport | undefined, chosen?: string): EditorState {
  if (!report) return { kind: 'reading' };
  const pick = (ok: (v: MediaProfileView) => boolean) => report.profiles.find((v) => v.profile.id === chosen && ok(v)) ?? report.profiles.find(ok);
  const running = pick((v) => v.state === 'running');
  if (running) return { kind: 'running', view: running };
  const restarting = pick((v) => v.state === 'starting' && !!v.restarting);
  if (restarting) return { kind: 'restarting', view: restarting };
  const starting = pick((v) => v.state === 'starting');
  if (starting) return { kind: 'starting', view: starting };
  const stopping = pick((v) => v.state === 'stopping');
  if (stopping) return { kind: 'stopping', view: stopping };
  if (!report.installs.length) return { kind: 'none' };
  const start = startableProfile(report.profiles, chosen);
  const last = report.profiles.find((v) => v.profile.id === (chosen ?? start?.profile.id) && (v.state === 'failed' || !!v.guardStop));
  return { kind: 'ready', ...(start ? { start } : {}), ...(last ? { last } : {}) };
}
