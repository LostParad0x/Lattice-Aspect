/**
 * The remote door (the owner, 2026-10-22; docs/REMOTE-COMPANION.md): a second listener on 127.0.0.1 that only Tailscale Serve
 * forwards to. It is off until the owner turns it on, and it admits only devices he paired on the PC while signed in as his
 * Tailscale login. These are the shapes Settings and the tray read; server/remote/devices.ts keeps the state, and no hash
 * or token ever leaves it.
 */
export type PairingState = 'pending' | 'approved' | 'denied' | 'claimed' | 'expired';

export interface RemoteDeviceView {
  id: string;
  name: string;
  login: string;
  /** The Tailscale address the device paired from (X-Forwarded-For as Serve set it). */
  from?: string;
  createdAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
  /** The device this status was read from (through the door). */
  current: boolean;
}

export interface RemotePairingView {
  id: string;
  /** Shown on the device and here, so the owner approves the request he is looking at (XXX-XXX). */
  code: string;
  name: string;
  login: string;
  host: string;
  from?: string;
  createdAt: string;
  expiresAt: string;
  state: PairingState;
}

export interface RemoteEventView {
  at: string;
  type: string;
  actor: string;
  summary: string;
}

export interface RemoteStatus {
  enabled: boolean;
  /** Set when remote.json was written by a newer build: the door stays off and nothing here changes until that build returns. */
  unavailable?: string;
  /** The listener on 127.0.0.1 that Tailscale Serve forwards to; error says why it is not listening while the switch is on. */
  door: { port: number; listening: boolean; error?: string };
  /** The Tailscale address and login the first approved pairing fixed; only they are admitted after that. */
  pinned: { host: string; login: string; at: string } | null;
  devices: RemoteDeviceView[];
  /** Requests of the last day, newest first. */
  pairings: RemotePairingView[];
  /** The last 20 remote-access events, newest first. */
  events: RemoteEventView[];
  /** Read through the remote door (a paired device): approving pairings and turning the door on are refused there. */
  viaDoor: boolean;
}
