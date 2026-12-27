import type { HostingStatus, MoveStep, StandbyHealth } from '@shared/collab/hosting';

/**
 * The Hosting tab's words (package 7C). Plain sentences a person reads; the engine's codes never show by themselves.
 */

export const MOVE_FLOW: readonly MoveStep[] = ['preflight', 'transferring', 'verified', 'fenced', 'retired'];

export const STEP_WORDS: Record<MoveStep, { label: string; about: string }> = {
  preflight: { label: 'Checking the device', about: 'Asking the device whether it can take the project: its version, its storage and what it already has.' },
  barrier: { label: 'Changes paused', about: 'Nobody’s changes are accepted while the project is copied. People keep working. Their changes wait on their devices.' },
  transferring: { label: 'Copying the project', about: 'The history, every document’s accepted text and the project’s files go to the device, which checks each piece.' },
  verified: { label: 'Copy checked', about: 'The device holds the whole project exactly as this host does.' },
  fenced: { label: 'This PC gave up hosting', about: 'From here hosting cannot go back to this PC. The device takes over as soon as it has the last step.' },
  accepted: { label: 'Taken over', about: 'The device is the host now.' },
  announced: { label: 'Members told', about: 'Members’ devices follow the new host.' },
  retired: { label: 'Moved', about: 'The device hosts the project. Members’ devices follow it, and the changes they made meanwhile are taken there.' },
  cancelled: { label: 'Move cancelled', about: 'Hosting stayed where it was. Changes are accepted again.' },
  failed: { label: 'Move could not finish', about: 'Hosting stayed where it was.' },
};

export const FREEZE_WORDS = [
  'While the project is copied, no change is accepted from anyone. People can keep working: documents, messages and proposals wait on their own devices and go to the new host when it is ready.',
  'Agent work already running stays on the device running it. Moving hosting gives the new host nothing of any device’s sign-ins or tools.',
  'Once this PC gives up hosting, the move only goes forward.',
];

export const ROLE_WORDS: Record<HostingStatus['role'], string> = {
  host: 'This PC hosts the project.',
  recovered: 'This PC hosts the project as a recovered continuation.',
  replica: 'This PC follows the host.',
  standby: 'This PC keeps the standby copy of the whole project.',
  retired: 'This PC hosted the project before. It now follows the new host and sends members who ask here on to it.',
  superseded: 'The project was recovered on another device. This PC hosts nothing now.',
};

/** `isHost`: whether this PC hosts the project; on a member's PC the words are about the host, not this PC (package T2). */
export function standbyWords(s: StandbyHealth, isHost = true): { label: string; tone: 'ok' | 'warn' | 'bad' | 'idle'; about: string } {
  switch (s.state) {
    case 'none': return isHost
      ? { label: 'No standby', tone: 'warn', about: 'Only this PC holds the whole project. Choose a device to keep a standby copy, so the project can be recovered if this PC is lost.' }
      : { label: 'No standby', tone: 'warn', about: 'Only the host has the whole project, and no device keeps a spare copy. This PC can offer to keep one, and the owner decides.' };
    case 'current': return { label: 'Up to date', tone: 'ok', about: 'The standby holds everything this host accepted.' };
    case 'lagging': return { label: 'Behind', tone: 'warn', about: s.reason ?? 'The standby is catching up.' };
    case 'absent': return { label: 'Not connected', tone: 'warn', about: s.reason ?? 'The standby has not been heard from recently.' };
    case 'ineligible': return { label: 'Cannot keep it', tone: 'bad', about: s.reason ?? 'That device cannot keep the whole project.' };
  }
}

export function durabilityWords(d: HostingStatus['durability']): { label: string; tone: 'ok' | 'warn' | 'idle'; about: string } {
  if (d === 'full') return { label: 'Kept on two devices', tone: 'ok', about: 'Everything this host accepted is also on the standby.' };
  if (d === 'reduced') return { label: 'Kept on this PC only', tone: 'warn', about: 'The project is still taking changes, but until a standby holds them they exist only on this PC.' };
  return { label: 'Known to the host', tone: 'idle', about: 'How many devices hold each change is known to the host.' };
}

export const RECOVER_WORDS = [
  'This PC becomes the host of a recovered copy of the same project, carrying on from the last change this copy has.',
  'It does not prove the old host stopped. If it comes back, what it accepted after this point is offered here to compare and take or leave, item by item. Nothing is merged unless you choose to.',
  'Members recognise the continuation on their own devices before they follow it. Agent work accepted before is never run again unless someone asks for it.',
];

export const shortHash = (h: string | null | undefined): string => (h ? h.slice(0, 10) : '—');
export const mb = (n: number): string => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`);
