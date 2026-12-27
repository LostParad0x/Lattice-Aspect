import type { Backend, RuntimeCatalog, RuntimeModel } from './unified.js';

/**
 * The owner's own defaults for a runtime (2026-11-13, the owner: "your recommendations are fine"): the model and effort his
 * own CLI uses when nothing is named, read by server/agents/managed/cli-defaults.ts from that CLI's own settings and handed
 * to the page with the runtime's catalog, so a new agent starts on what his CLI would use. His usage rule: a turn through
 * the app never costs more usage than the same turn in the CLI.
 *
 * Where each comes from: Claude Code, the `model`, `effortLevel` and per-model `modelSettings.<model>.effortLevel` keys of
 * its user settings file; Codex, the top-level `model` and `model_reasoning_effort` of its config.toml; Grok, `[models]`
 * `default` and `default_reasoning_effort` of its config.toml, or the model its `grok models` marks as default; agy, the
 * `model` key of its settings.json (its effort is a variant of the model); Cursor, the model its `--list-models` marks as
 * current (else default). Local · Strata has no CLI, and Local · Hermes already starts on "your Hermes default".
 */
export interface CliDefaults {
  /** The CLI they come from, as the page names it ("Claude Code", "Codex", "Grok", "agy", "Cursor"). */
  cli: string;
  /** The catalog row his CLI starts on when nothing is named, when the catalog lists it. */
  model?: string;
  /** His default effort for every model, when he set one. */
  effort?: string;
  /** His default effort for one model (Claude Code keeps it per model), by catalog row id; wins over effort. */
  efforts?: Record<string, string>;
}

/** The CLI each runtime's defaults are read from; Local has none of its own. */
export const DEFAULTS_CLI: Partial<Record<Backend, string>> = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok', antigravity: 'agy' };

/** His default effort for this model, when he set one (it may be one the model does not take: see defaultEffortTaken). */
export const cliEffortFor = (d: CliDefaults | undefined, model: string): string | undefined => d?.efforts?.[model] ?? d?.effort;

/** His default effort for this model, only when the model is listed and takes it. */
export function defaultEffortTaken(d: CliDefaults | undefined, entry: Pick<RuntimeModel, 'efforts'> | undefined, model: string): string | undefined {
  const e = cliEffortFor(d, model);
  return e && entry?.efforts.includes(e) ? e : undefined;
}

/**
 * The model a new agent's form starts on: the one a shared file suggests when the runtime lists it; else the owner's own
 * CLI default when the runtime lists it; else the runtime's first row, as before. offered: the rows the form shows (Local's
 * sub-runtime filters them). Nothing is ever chosen that the runtime does not list.
 */
export function startingModel(catalog: Pick<RuntimeCatalog, 'models' | 'defaults'> | undefined, opts: { prefer?: string; offered?: RuntimeModel[] } = {}): string {
  const rows = opts.offered ?? catalog?.models ?? [];
  const has = (id: string | undefined): id is string => !!id && rows.some((m) => m.id === id);
  if (has(opts.prefer)) return opts.prefer;
  if (has(catalog?.defaults?.model)) return catalog!.defaults!.model!;
  return rows[0]?.id ?? '';
}

/** A model row as a picker shows it: the owner's own CLI default says so. */
export function modelChoice(catalog: Pick<RuntimeCatalog, 'defaults'> | undefined, m: Pick<RuntimeModel, 'id' | 'label'>): string {
  const d = catalog?.defaults;
  // a runtime's own "(default)" row is the account's default: beside the owner's CLI default it says so, and on the
  // owner's own row it gives way, so a picker never reads as having two defaults
  const plain = m.label.replace(/ \(default\)$/, '');
  if (d?.model === m.id) return `${plain} · your ${d.cli} default`;
  return d?.model && plain !== m.label ? `${plain} (account default)` : m.label;
}

/**
 * The words for "no effort chosen", which since 2026-11-13 means his CLI's default effort: with its value where he set one
 * and the model takes it ("Your Claude Code default (high)"), else the CLI's own default for that model. A runtime with no
 * CLI of its own (Local · Strata) keeps "Runtime default".
 */
export function defaultEffortChoice(provider: Backend, catalog: Pick<RuntimeCatalog, 'models' | 'defaults'> | undefined, model: string): string {
  const cli = catalog?.defaults?.cli ?? DEFAULTS_CLI[provider];
  if (!cli) return 'AI tool’s default';
  const entry = catalog?.models.find((m) => m.id === model), e = defaultEffortTaken(catalog?.defaults, entry, model);
  return e ? `Your ${cli} default (${e})` : `${cli}’s own default`;
}

/** Efforts in the order known across runtimes (2026-11-13): Grok's own list (none, minimal, low, medium, high, xhigh, max)
 * holds Claude's (low to max) and Codex's (minimal to xhigh). A name outside it has no known place. */
export const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const effortRank = (e: string | undefined): number | undefined => { const i = (EFFORT_ORDER as readonly string[]).indexOf((e ?? '').toLowerCase()); return i < 0 ? undefined : i; };
