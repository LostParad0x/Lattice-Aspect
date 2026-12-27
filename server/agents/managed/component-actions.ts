import type { ComponentActionOutcome, ComponentRecord } from '../../../shared/components.js';

/**
 * The action port (Phase 2, 2026-11-25; docs/COMPONENTS.md "Phase 2"): how a component's actions reach the module that owns
 * what they act on, without the managed service importing that module. The service holds a late-bound lookup
 * (ManagedSessions deps.componentActions, by the record's type; app.ts binds it, as it binds the app's tools) and calls it only
 * from actComponent, which the page's guarded act route alone reaches. The service keeps the order: its own checks, then
 * precheck (refusing with nothing stored), then the press recorded durably, then run, then the outcome revision. A press is
 * never repeated by the app, at a restart or otherwise.
 *
 * Every argument an action uses comes from the record (and the evidence it keeps), never from the page, the request body or
 * an agent: the act route's body names only the record's revision, the press and the action.
 */

/** Where a press came from: the PC, or the remote door (the request's listener). */
export interface ComponentActionPlace {
  door: boolean;
  /** The local owner's current HTTP response only. Never part of a component, action result or event. */
  showWebhookSecret?: (secret: string) => void;
}

/** The newest evidence snapshot the record keeps that still reads whole (size and SHA-256 checked), or undefined. */
export type ComponentKept = () => { id: string; kind: string; at: string; value: unknown } | undefined;

/** One press as the port sees it: the record as it is stored now, the action's name, where it came from, and its evidence. */
export interface ComponentPress {
  record: ComponentRecord; action: string; place: ComponentActionPlace; kept: ComponentKept;
  /** The one choice the press carries (the model card's window), already checked against the record (ComponentActionDef.option). */
  option?: number;
}

/**
 * What precheck answers: go on, or refuse with nothing recorded (`error`: a coded error, whose code and sentence the page
 * shows). A refusal may carry a new body saying what changed (a recipe gone, values refused), written as a revision before
 * the refusal is returned.
 */
export type ComponentPrecheck = { ok: true } | { ok: false; error: Error; body?: unknown };

/** What a run did: done, with what it made (ids and names, componentActionOutcomeSchema), or refused with the owner's sentence. */
export type ComponentActionResult = { status: 'done'; outcome?: ComponentActionOutcome } | { status: 'refused'; reason: string };

/** A snapshot of the live source, in the evidence's own form: kind (COMPONENT_TYPE_RE) and a JSON value. */
export interface ComponentSnapshot { kind: string; value: unknown }

export interface ComponentActionPort {
  /** The live checks before anything is recorded (module on, not paused, the place allowed, the target ready). */
  precheck(press: ComponentPress): ComponentPrecheck | Promise<ComponentPrecheck>;
  /** Does it, every argument from press.record and press.kept. A throw is read as refused with its message. */
  run(press: ComponentPress): Promise<ComponentActionResult>;
  /** The live source as a snapshot, for the second evidence snapshot a press takes when it differs from the newest kept. */
  live?(record: ComponentRecord): ComponentSnapshot | undefined;
}
