import { randomBytes } from 'node:crypto';
import type { LiveSession, WorkerAudit } from './live-worker.js';

/**
 * What a call needs from whatever negotiates it (2026-11-02): start a session for the page's SDP offer, cut the
 * model's current spoken turn, stop. The real one is the Hermes Live Voice worker (live-worker.ts); tests and the
 * QA stand-in (AGENTIC_OS_VOICE_SIMULATE=1) use the ones below, which never start a process or reach the network.
 */
export interface VoiceEngine {
  readonly kind: 'live-voice' | 'simulated' | 'mock';
  start(input: { offer: string; voice: string; language?: 'en' | 'es' | 'de'; instructions?: string }): Promise<LiveSession>;
  /** The worker process's identity, when it has one (recovery after a crash ends exactly it). */
  readonly identity?: { pid: number; createdAt: string; executable: string };
  interrupt(turnId: string): Promise<boolean>;
  stop(): Promise<void>;
  /** The interpreter on the worker's fenced Codex thread (the live worker only); the first call makes the thread. */
  interpret?(text: string, instructions: string, opts?: { model?: string; effort?: 'minimal' | 'low' | 'medium' }): Promise<{ text: string; ms: number }>;
  /** After stop: what the hidden thread did, as counts (the live worker only). */
  readonly audit?: WorkerAudit;
  /** The engine ended without being asked: the call cannot continue. */
  onExit?: () => void;
}

/** QA stand-in: answers any offer; the page is told it is simulated and uses no WebRTC. */
export class SimulatedEngine implements VoiceEngine {
  readonly kind = 'simulated' as const;
  onExit?: () => void;
  interrupts: string[] = [];
  stopped = false;
  async start(): Promise<LiveSession> {
    return { answer: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=simulated\r\n', threadId: `sim_${randomBytes(6).toString('hex')}` };
  }
  async interrupt(turnId: string): Promise<boolean> {
    this.interrupts.push(turnId);
    return true;
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
}
