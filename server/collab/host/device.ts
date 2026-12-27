import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CollabBody } from '../../../shared/collab/ipc.js';
import type { DeviceId, PersonId } from '../../../shared/collab/ids.js';
import type { SignedStatement } from '../../../shared/collab/protocol.js';
import { fromB64url, toB64url } from '../core/bytes.js';
import { checkDelegation, createDeviceKey, cryptoRandom, deviceKeyFromMarshalled, marshalDeviceKey } from '../core/identity.js';
import { deviceCode, readDelegationCode } from '../identity/codes.js';

/**
 * The unattended host's identity (Shared projects package 7B; docs/collab/ARCHITECTURE.md decision 7): a device key of its
 * own and a delegation from the person who runs it, never a person key, never a provider sign-in.
 *
 * - `init` makes the device key and shows its device code (`LDV1-…`, the same code a second installation shows).
 * - The person pastes that code into Lattice Aspect on their PC (the identity's step that authorises a device from its code), which
 *   gives a delegation code (`LDG1-…`).
 * - `authorise` takes that code: it must be signed by the person it names, name this device, and be valid now.
 *
 * Where it is kept: `<data folder>/collab/host/device.json` (the device key) and `delegation.json` (the person's signed
 * statement, public), written with mode 0600. On Linux and macOS the host refuses to start if the key file can be read by
 * anyone but its own user; on Windows the folder's permissions are the service account's profile's (docs/collab/HEADLESS-HOST.md).
 * The key is read only by the host process, handed to its engine in memory, and never printed or logged.
 */

export const hostDir = (dataDir: string): string => path.join(dataDir, 'collab', 'host');
const deviceFile = (dataDir: string) => path.join(hostDir(dataDir), 'device.json');
const delegationFile = (dataDir: string) => path.join(hostDir(dataDir), 'delegation.json');

interface DeviceFile { v: 1; deviceId: DeviceId; deviceKey: string; createdAt: number }
interface DelegationFile { v: 1; personId: PersonId; label: string; delegation: SignedStatement; revocations: SignedStatement[] }

export class HostSetupError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

function writePrivate(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
}

/**
 * Refuses a system account (BRIEF.md 13.5: a least-privileged user, never an automatic system-level account): root on
 * Linux and macOS, and SYSTEM or a machine account on Windows. Null when the user is fine.
 */
export function privilegeProblem(): string | null {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return 'The host does not run as root. Run it as a dedicated user of its own.';
  let name = '';
  try { name = os.userInfo().username; } catch { name = ''; }
  if (process.platform === 'win32' && (name.toUpperCase() === 'SYSTEM' || name.endsWith('$'))) return 'The host does not run as SYSTEM or a machine account. Run it as a dedicated standard user.';
  return null;
}

/** Makes the device key once; a second `init` shows the same device code and changes nothing. */
export async function initDevice(dataDir: string, now = Date.now()): Promise<{ deviceId: DeviceId; deviceCode: string; created: boolean }> {
  const existing = readDevice(dataDir);
  if (existing) return { deviceId: existing.deviceId, deviceCode: deviceCode(existing.deviceId), created: false };
  const device = createDeviceKey(cryptoRandom);
  const body: DeviceFile = { v: 1, deviceId: device.deviceId, deviceKey: toB64url(await marshalDeviceKey(device)), createdAt: now };
  writePrivate(deviceFile(dataDir), JSON.stringify(body));
  return { deviceId: device.deviceId, deviceCode: deviceCode(device.deviceId), created: true };
}

function readDevice(dataDir: string): DeviceFile | null {
  let text: string;
  try { text = fs.readFileSync(deviceFile(dataDir), 'utf8'); } catch { return null; }
  let body: DeviceFile;
  try { body = JSON.parse(text) as DeviceFile; } catch { throw new HostSetupError('device-unreadable', 'The host\'s device key file cannot be read.'); }
  const bytes = body?.v === 1 ? fromB64url(body.deviceKey) : null;
  if (!bytes) throw new HostSetupError('device-unreadable', 'The host\'s device key file cannot be read.');
  try { if (deviceKeyFromMarshalled(bytes).deviceId !== body.deviceId) throw new Error('mismatch'); } catch { throw new HostSetupError('device-unreadable', 'The host\'s device key does not match the device it names.'); }
  return body;
}

/** Takes the delegation code the person's own installation gave for this device. */
export function authoriseDevice(dataDir: string, code: string, now = Date.now()): { personId: PersonId; deviceId: DeviceId; label: string } {
  const device = readDevice(dataDir);
  if (!device) throw new HostSetupError('not-set-up', 'Run init first: the host has no device key yet.');
  const read = readDelegationCode(code);
  if (!read.ok) throw new HostSetupError('bad-code', read.detail);
  const checked = checkDelegation(read.content.delegation, { deviceId: device.deviceId, now });
  if (!checked.ok) throw new HostSetupError('bad-code', checked.detail);
  const previous = readDelegation(dataDir);
  if (previous && previous.personId !== checked.body.personId) throw new HostSetupError('other-person', 'This host already acts for another person. Set it up again in a fresh data folder to change who it acts for.');
  const label = (read.content.displayName ?? 'Unattended host').slice(0, 120);
  const body: DelegationFile = { v: 1, personId: checked.body.personId as PersonId, label, delegation: read.content.delegation, revocations: read.content.revocations };
  writePrivate(delegationFile(dataDir), JSON.stringify(body));
  return { personId: body.personId, deviceId: device.deviceId, label };
}

function readDelegation(dataDir: string): DelegationFile | null {
  try { const body = JSON.parse(fs.readFileSync(delegationFile(dataDir), 'utf8')) as DelegationFile; return body?.v === 1 ? body : null; } catch { return null; }
}

/**
 * What the engine's identity.provide takes, checked now: the key file private (Linux and macOS), the delegation still
 * valid for this device. Throws a coded setup error the CLI shows.
 */
export function engineIdentityOf(dataDir: string, now = Date.now()): CollabBody<'identity.provide'> {
  const device = readDevice(dataDir);
  if (!device) throw new HostSetupError('not-set-up', 'Run init first: the host has no device key yet.');
  if (process.platform !== 'win32' && (fs.statSync(deviceFile(dataDir)).mode & 0o077) !== 0) throw new HostSetupError('key-exposed', 'The device key file can be read by other users; make it readable by the host\'s own user only (chmod 600).');
  const d = readDelegation(dataDir);
  if (!d) throw new HostSetupError('not-authorised', 'Run authorise with the delegation code from your copy of Lattice Aspect first.');
  const checked = checkDelegation(d.delegation, { deviceId: device.deviceId, now });
  if (!checked.ok) throw new HostSetupError('not-authorised', `The host's delegation is not valid now (${checked.detail}) Authorise it again.`);
  return { personId: d.personId, deviceId: device.deviceId, deviceKey: device.deviceKey, delegation: d.delegation, label: d.label, revocations: d.revocations.slice(0, 64) };
}

export const hostDeviceId = (dataDir: string): DeviceId | null => readDevice(dataDir)?.deviceId ?? null;
