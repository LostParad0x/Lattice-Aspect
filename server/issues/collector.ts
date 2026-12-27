import type { IssueActor } from '../../shared/issues.js';

/**
 * Collector actors (2026-11-19; BUILD-RECORD "Provenance"): the only actors whose facts are stored as observed (an
 * observed check, an observed build's contents, an observed install stage, an observed running state). One is minted only
 * here, in the service's process, by code that took a fact from a source the service itself trusts: the release
 * controller's receipts, the check scripts' receipts, the app's own self-observation (the wiring step, package A3). A
 * route, an agent tool or an import builds its actor from the request and can never mint one: the service checks each
 * collector against this set, so an object with `kind: 'collector'` typed into a payload or constructed by hand is
 * refused.
 */
const minted = new WeakSet<object>();

export function mintCollector(id: string, label = id): IssueActor {
  const actor: IssueActor = Object.freeze({ kind: 'collector', id: id.slice(0, 120), label: label.slice(0, 120), via: 'release-controller' }) as IssueActor;
  minted.add(actor);
  return actor;
}

/** Whether this actor is a collector minted in this process (never one built from a request or a payload). */
export const isCollector = (actor: IssueActor | undefined): boolean => !!actor && actor.kind === 'collector' && minted.has(actor);
