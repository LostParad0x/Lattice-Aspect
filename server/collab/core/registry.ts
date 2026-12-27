import type { ZodType } from 'zod/v3';
import type { Capability, ExecutionAction } from '../../../shared/collab/access.js';
import type { ScopeId } from '../../../shared/collab/ids.js';
import type { Command, EventActor, LogEvent, RejectCode } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import type { RecipientView } from './projection.js';

/**
 * The command registry: what each command type checks, which event it appends and how that event changes the state.
 * The log's state machine (log.ts) knows none of the types; later packages (messages, tasks, documents, assignments)
 * register theirs here and the state machine runs them unchanged.
 */

export interface DecideContext<P> {
  /** The state before the command. Read it; never change it here (reduce does, after the event is stored). */
  state: Readonly<ProjectState>;
  command: Command;
  payload: P;
  actor: EventActor;
  /** The host's clock, for expiry checks only. Nothing is ordered by it. */
  now: number;
}

export interface DecidedEvent {
  payload: unknown;
  /** Who may receive the event: holders of this scope (the whole project when left out). */
  scopeId?: ScopeId;
  /** And, when set, only those with this capability as well. */
  audience?: Capability | null;
  /** The scope a resource left, so its holders learn it went without learning where. */
  withdrawFrom?: ScopeId | null;
}

export type Decision = { ok: true; event: DecidedEvent } | { ok: false; code: RejectCode; detail: string };

/**
 * What a command needs, for the host's effective-access check (access.ts `effectiveAccess`): a capability in a scope
 * (the whole project when left out) and, for an agent's command, the execution action (`agent.run` when left out).
 */
export interface AccessNeed {
  capability: Capability;
  scopeId?: ScopeId;
  action?: ExecutionAction;
}

export interface CommandSpec<P = any> {
  type: string;
  payload: ZodType<P, any, any>;
  /**
   * Accepted from someone who is not (yet) a member: 'always' (redeeming an invitation) or 'genesis', only while the
   * project does not exist yet (creating it). Anything else from a non-member is refused and nothing is stored for it.
   */
  allowNonMember?: 'always' | 'genesis';
  /** A person's own decision, never an agent's: membership, access, grants and devices. */
  personOnly?: boolean;
  /** Changes what someone may receive; after it, every member's access revision is worked out again. */
  affectsAccess?: boolean;
  /**
   * The lifecycles besides `active` in which the command is still taken (package 7B): restoring and deleting an archived
   * project, the host's availability notice and retention. Every other command is refused `project-closed` outside
   * `active`, as before.
   */
  allowedWhile?: ReadonlyArray<'archived' | 'deleted'>;
  /**
   * Package 7A: `recovery` is the one command the log takes on a device that is not the host: a recovery from the replica
   * this device holds, signed by this device itself, naming the current lineage and epoch. Every other check runs.
   */
  authority?: 'recovery';
  /** The target the command must name; the host refuses one that names another. */
  target(payload: P, command: Command, actor: EventActor): { type: string; id: string };
  /**
   * What the command needs; the host runs the one effective-access function on it for every command, after `decide`.
   * Left out, a command needs `read` in the whole project. Null: `decide` answers for itself (used where the target is
   * hidden from the sender, so the answer stays the one a missing target gets).
   */
  access?(payload: P, state: Readonly<ProjectState>, actor: EventActor): AccessNeed | AccessNeed[] | null;
  decide(ctx: DecideContext<P>): Decision;
  /**
   * Applies an accepted event to the state, live and when the log is replayed. Deterministic: it reads only the state
   * and the event, never a clock or a random source, so every replica that replays the log reaches the same state.
   */
  reduce(state: ProjectState, event: LogEvent): void;
  /** What one recipient may see of an event they may receive at all; return null to hide it, or a redacted copy. */
  project?(event: LogEvent, view: RecipientView, state: Readonly<ProjectState>): LogEvent | null;
}

/** Keeps the payload's type from its schema, so a spec's functions are checked against what the schema produces. */
export const defineCommand = <P>(spec: CommandSpec<P>): CommandSpec<P> => spec;

export class CommandRegistry {
  private specs = new Map<string, CommandSpec>();

  register(spec: CommandSpec): this {
    if (this.specs.has(spec.type)) throw new Error(`the command type ${spec.type} is already registered`);
    this.specs.set(spec.type, spec);
    return this;
  }

  get(type: string): CommandSpec | undefined {
    return this.specs.get(type);
  }

  has(type: string): boolean {
    return this.specs.has(type);
  }

  types(): string[] {
    return [...this.specs.keys()];
  }
}
