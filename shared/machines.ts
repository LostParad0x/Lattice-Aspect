/**
 * Other computers (2026-12-22, docs/LOCAL-MODELS.md "Other computers"; the owner: "I need to be able to connect Lattice to
 * my new Workstation … But I want to be able to keep controlling Lattice from my main desktop"). A computer the person can
 * already sign in to with SSH lends this one its model servers. Lattice Aspect stays here: it opens one SSH connection,
 * which carries a small helper's messages and the model traffic, and nothing listens on a network address on either side.
 *
 * What a computer may be asked is fixed (server/machines/helper.mjs): its readings, the model servers it has, and Start or
 * Stop of one the person chose. There is no way to send it a command.
 */

export const MACHINES_MAX = 8;
export const MACHINE_SERVERS_MAX = 6;
export const MACHINE_ID = /^[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?$/;
/** A user service's name, as systemd writes it. */
export const MACHINE_UNIT = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,119}\.service$/;
/** What the person types: a name from their SSH settings, or name@address. */
export const MACHINE_SSH = /^(?:[A-Za-z0-9._-]{1,64}@)?[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/;

export type ServerKind = 'strata' | 'llama.cpp' | 'vllm' | 'ollama' | 'sglang' | 'comfyui';
/** Whether agents can talk to it. ComfyUI makes pictures and video, and only Creative Studio reaches it. */
export const isModelServer = (s: { kind: ServerKind }): boolean => s.kind !== 'comfyui';
/** A model server on that computer that the person chose to use. */
export interface MachineServer {
  id: string; label: string; kind: ServerKind; unit: string; port: number; healthPath: string;
  /** What an agent on it is bound to: one service on one computer, for good (server/machines/service.ts, endpointIdOf). */
  endpointId: string;
  /** The graphics card it was last seen loaded on, and how much of it it held. */
  card?: string; memoryMib?: number;
}
export interface Machine {
  id: string; label: string; ssh: string; connect: boolean; servers: MachineServer[]; addedAt: string;
  /** Pictures and video there: whether it is set up, the card it was last seen on, and how much of it it held (as a server's own). */
  engine?: { ready?: true; card?: string; memoryMib?: number };
}

/**
 * Pictures and video on another computer (docs/SHARED-COMPUTE.md): ComfyUI, which Lattice Aspect sets up there in the
 * person's own folder, as a service of theirs on 127.0.0.1. Every file it is made of is listed in Lattice Aspect with its
 * size and SHA-256 (server/machines/engine-lock.json), and so is every model it is asked to download.
 */
export const ENGINE_UNIT = 'lattice-comfyui.service', ENGINE_ID = 'lattice-comfyui', ENGINE_PORT = 8188;
export interface EngineJob {
  kind: 'setup' | 'models'; state: 'working' | 'done' | 'failed' | 'cancelled'; step: 'start' | 'download' | 'unpack' | 'install' | 'test' | 'done';
  received: number; total: number; files?: Array<{ name: string; bytes: number; received: number }>; detail?: string; at: string;
}
export interface EngineView {
  state: 'none' | 'ready'; version?: string; /** This Lattice Aspect sets up another version. */ outdated?: true;
  card?: { name: string; memoryMib: number };
  /** Why it can't be set up there. */
  why?: string;
  /** What a set-up downloads, what it needs free while it runs, and what is free. */
  downloadBytes?: number; roomBytes?: number; freeBytes?: number;
  job?: EngineJob;
  models: Array<{ folder: string; name: string; bytes: number }>;
}
/** A model file as the helper downloads it: from Hugging Face, at one commit, with its SHA-256. */
export interface EngineFile { name: string; folder: string; bytes: number; sha256: string; repo: string; commit: string; path: string }

export interface GpuReading { /** Its place on the PCI bus. */ id?: string; name: string; busyPercent?: number; memoryUsedMib?: number; memoryTotalMib?: number; temperatureC?: number; powerW?: number }
/** A program holding a card's memory that is not one of the chosen servers, so Start can say what it would compete with. */
export interface GpuProgram { name: string; pid: number; memoryMib: number; card?: string; /** It has opened the card for compute, so it may still be loading. */ compute?: boolean }
export interface MachineReading {
  at: string;
  cpu: { name: string; threads: number; busyPercent?: number; temperatureC?: number };
  memory: { usedMib: number; totalMib: number };
  gpus: GpuReading[];
  gpuPrograms: GpuProgram[];
  /** What the chosen servers hold of each card now. */
  held?: Array<{ unit: string; card: string; memoryMib: number }>;
  /** Every graphics card there was read. Without it, a card that looks free may not be. */
  whole?: boolean;
}
export type UnitState = 'running' | 'starting' | 'stopping' | 'stopped' | 'failed' | 'missing';
/** A model server the helper found there. */
export interface FoundServer { unit: string; label: string; kind: ServerKind; port: number; healthPath: string; state: UnitState }
export interface MachineFacts { os: string; helper: string; node: string }

/**
 * off: the person turned the connection off. no-helper: signed in, and the helper is not there or is another version.
 * lost: it was connected and is being tried again. failed: it cannot connect, and `detail` says why.
 */
export type MachinePhase = 'off' | 'connecting' | 'no-helper' | 'connected' | 'lost' | 'failed';
export interface MachineServerView extends MachineServer {
  state: UnitState | 'unknown';
  /** It is this service that answers on its port there, and SSH carries it here. `blocked`: that computer's SSH settings refuse its port. */
  reach: 'yes' | 'no' | 'blocked';
  /** systemd's own name for this start of it, so a yes to stopping it means this one. */
  run?: string;
  detail?: string;
}
/** A model server that a start would stop first: which one, and which start of it. */
export interface RunningServer { id: string; label: string; run: string }
/**
 * The person's own answers, each to exactly what they were shown: the servers a switch stops, what else uses the card
 * (StartDoubt keys), and clearing systemd's count after repeated failures. Anything that changed since is asked again.
 */
export interface StartAnswers { switch?: Array<{ id: string; run: string }>; anyway?: string[]; recover?: boolean }
/** The same as they arrive from the page: anything else in them is left out. */
export function startAnswersOf(raw: unknown): StartAnswers {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    ...(Array.isArray(b.switch) ? { switch: b.switch.slice(0, 8).flatMap((x: unknown) => { const v = (x ?? {}) as Record<string, unknown>; return typeof v.id === 'string' && typeof v.run === 'string' ? [{ id: v.id, run: v.run }] : []; }) } : {}),
    ...(Array.isArray(b.anyway) ? { anyway: b.anyway.slice(0, 40).filter((x): x is string => typeof x === 'string') } : {}), ...(b.recover === true ? { recover: true } : {}),
  };
}
/** What a start still needs a yes to, sent with CONFIRM_REQUIRED. */
export interface StartQuestion { running?: RunningServer[]; doubts?: string[]; recover?: true }
export interface MachineView {
  machine: Machine;
  phase: MachinePhase;
  detail?: string;
  /** no-helper: whether an older one is there, so the button says Update. */
  helperOutdated?: boolean;
  since?: string;
  facts?: MachineFacts;
  reading?: MachineReading;
  /** The last look at its readings failed, so none are shown. */
  unread?: true;
  servers: MachineServerView[];
  /** Pictures and video there, and its service once it is set up. */
  engine?: EngineView & { server?: MachineServerView };
}
export interface MachinesReport { machines: MachineView[]; /** Names in the person's own SSH settings, to pick from. */ known: string[] }

export const isMachineEndpoint = (id: string): boolean => id.startsWith('machine-');

/** A short id from a label, unused among `taken`. */
export function machineSlug(label: string, taken: readonly string[], max = 15): string {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '') || 'pc';
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) {
    const tail = `-${n}`, next = `${base.slice(0, max - tail.length).replace(/-+$/, '')}${tail}`;
    if (!taken.includes(next)) return next;
  }
}

/** What an agent on one of these servers means for the person's files, said wherever one is chosen. */
export const machineDisclosure = (label: string): string => `Your files stay on this PC. What an agent reads or writes in its conversation is sent to ${label} over SSH, because the model runs there.`;

/** Something a start can't rule out or would compete with. `key` names it, so a yes is to this and nothing else. */
export interface StartDoubt { key: string; text: string }
const BUSY_MIB = 2048, GROWS_MIB = 256;
const size = (mib: number) => `${(mib / 1024).toFixed(1)} GB`;

/** The card a server would load on: the one it was last seen on, else the largest one. Of several that large, the fullest. */
export function targetCard(reading: MachineReading, server: Pick<MachineServer, 'card'>): GpuReading | undefined {
  const seen = server.card ? reading.gpus.find((g) => g.id === server.card) : undefined;
  return seen ?? [...reading.gpus].sort((a, b) => (b.memoryTotalMib ?? 0) - (a.memoryTotalMib ?? 0) || foreignMib(b, reading) - foreignMib(a, reading))[0];
}
/** What a card holds beyond the chosen servers: every program there, whoever runs it, as the card itself counts it. */
export const foreignMib = (card: GpuReading, reading: MachineReading): number => Math.max(0, (card.memoryUsedMib ?? 0) - (reading.held ?? []).filter((h) => h.card === card.id).reduce((n, h) => n + h.memoryMib, 0));

/**
 * What stands against starting a server now, from two readings a moment apart: a card that could not be read, programs
 * that hold it (one large or several small), one that has it open and may still be loading, memory that is still growing,
 * and too little room for what this server held last time. Another card's use is no reason. None: the start goes ahead.
 */
export function startDoubts(label: string, server: Pick<MachineServer, 'label' | 'card' | 'memoryMib'>, first: MachineReading | undefined, second: MachineReading | undefined): StartDoubt[] {
  const unread: StartDoubt = { key: 'unread', text: `Lattice Aspect couldn’t read the graphics cards on ${label} just now, so it can’t tell whether something is using them.` };
  if (!first?.whole || !second?.whole) return [unread];
  if (!second.gpus.length) return []; // a computer with no graphics card
  const card = targetCard(second, server), before = first.gpus.find((g) => g.id === card?.id);
  if (!card || !before) return [unread];
  const out: StartDoubt[] = [], here = second.gpuPrograms.filter((p) => !p.card || p.card === card.id), big = here.filter((p) => p.memoryMib >= BUSY_MIB), small = here.filter((p) => p.compute && p.memoryMib < BUSY_MIB);
  const used = foreignMib(card, second), named = (list: GpuProgram[]) => { const names = [...new Set(list.map((p) => p.name))]; return `${names.slice(0, 2).join(' and ')}${names.length > 2 ? ` and ${names.length - 2} more` : ''}`; };
  const many = (list: GpuProgram[]) => new Set(list.map((p) => p.name)).size > 1;
  if (big.length) out.push(...big.map((p, i) => ({ key: `program:${p.pid}`, text: i ? '' : `${named(big)} already ${many(big) ? 'use' : 'uses'} ${size(big.reduce((n, p) => n + p.memoryMib, 0))} of ${label}’s graphics memory, and Lattice Aspect didn’t start ${many(big) ? 'them' : 'it'}. A model used now may not fit, or may slow ${many(big) ? 'them' : 'it'} down.` })));
  else if (used >= BUSY_MIB) out.push({ key: 'card', text: `Other programs together use ${size(used)} of ${card.name} on ${label}. A model used now may not fit, or may slow them down.` });
  if (small.length) out.push(...small.map((p, i) => ({ key: `program:${p.pid}`, text: i ? '' : `${named(small)} on ${label} ${many(small) ? 'have' : 'has'} the graphics card open for compute and may still be loading.` })));
  if (used - foreignMib(before, first) >= GROWS_MIB) out.push({ key: 'growing', text: `Something on ${label} is loading into graphics memory right now.` });
  const free = (card.memoryTotalMib ?? 0) - used;
  if (server.memoryMib && server.memoryMib > free) out.push({ key: 'room', text: `${server.label} used ${size(server.memoryMib)} last time, and ${size(free)} is free.` });
  return out;
}
