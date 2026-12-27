import type { ComponentType, LazyExoticComponent } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { JsonValue, LinkGroup, PanelContextMode } from '@shared/workspaces';
import type { ModuleId } from '@shared/modules';

/**
 * The common panel contract. A panel type is a stable id with a lazy renderer, validated parameters, a multiplicity
 * rule, sizes, the capabilities it needs and the context modes it supports. Its parameters are references (a session
 * key, a file reference, a scope), never content or credentials; anything live (a process, a session, a draft) is
 * owned by a service or a store, so moving, hiding or closing a panel never changes it.
 */

export type PanelParams = Record<string, JsonValue>;

export interface ResolvedContext {
  mode: PanelContextMode;
  /** The project this panel shows: the workspace's (follow), its own (pinned), or undefined. */
  projectId: string | undefined;
  group?: LinkGroup;
  /** The workspace's own project, shown in the panel's context label. */
  workspaceProjectId: string | undefined;
}

export interface PanelProps<P extends PanelParams = PanelParams> {
  panelId: string;
  params: P;
  /** Updates this panel's own parameters (references only); saved with the workspace. */
  setParams: (patch: Partial<P>) => void;
  context: ResolvedContext;
  /** Shown in its group (its tab is the visible one). Hidden panels pause expensive work, never their resources. */
  visible: boolean;
  /** The focused panel. */
  active: boolean;
  setTitle: (title: string) => void;
  /** True while the panel lives in a native popout window (its document is that window's). */
  popout: boolean;
}

export type PanelCategory = 'Work' | 'Agents' | 'Knowledge' | 'System';
export type Capability = 'desktop' | 'terminal';

export interface PanelTypeDef<P extends PanelParams = PanelParams> {
  type: string;
  title: string;
  description: string;
  icon: LucideIcon;
  category: PanelCategory;
  /**
   * 'directory': repeated opening focuses the one already in the workspace ("Open another" makes a second one).
   * 'resource': each instance shows one resource; opening the same resource focuses the panel showing it.
   */
  multiplicity: 'directory' | 'resource';
  /** For resource panels: the resource shown, so opening it again focuses that panel instead of making another. */
  resourceKey?: (params: P) => string | undefined;
  contexts: PanelContextMode[];
  defaultContext: PanelContextMode;
  minSize: { width: number; height: number };
  defaultSize?: { width?: number; height?: number };
  requires?: Capability[];
  /** The optional module this tool belongs to (shared/modules.ts). While that module is off the tool is not offered
   * anywhere, and a panel of it already in a workspace says so instead of rendering (upgrade plan 1.10). */
  module?: ModuleId;
  /** For a tool only part of which belongs to its module (upgrade plan 5.2): the module these parameters need, or
   * undefined when they need none. The Canvas panel scoped to a team is the team's own map, which is the core's. */
  moduleFor?: (params: PanelParams) => ModuleId | undefined;
  /** Validates stored or imported parameters and fills defaults. Unknown keys are dropped. */
  parse: (raw: unknown) => P;
  /** The tab's title for these parameters, when the panel has not set one itself. */
  titleFor?: (params: P) => string | undefined;
  component: LazyExoticComponent<ComponentType<PanelProps<P>>>;
  /** 'always' keeps the panel's DOM while hidden (terminals, editors, browsers); default renders only while shown. */
  renderer?: 'always' | 'onlyWhenVisible';
}

/** Helpers for parsing parameters: each returns the value when it has the right shape, else the fallback. */
export const p = {
  str: (v: unknown, max = 600): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined),
  num: (v: unknown, lo: number, hi: number): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : undefined),
  bool: (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined),
  obj: (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}),
  oneOf: <T extends string>(v: unknown, list: readonly T[]): T | undefined => (typeof v === 'string' && (list as readonly string[]).includes(v) ? (v as T) : undefined),
};

/** Drops undefined values so parameters stay plain JSON. */
export function clean<T extends Record<string, unknown>>(o: T): PanelParams {
  const out: PanelParams = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v as JsonValue;
  return out;
}
