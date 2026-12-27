import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Backend, RuntimeModel } from '../../../shared/unified.js';
import { DEFAULTS_CLI, type CliDefaults } from '../../../shared/cli-defaults.js';
import { antigravityPaths } from './antigravity-settings.js';

/**
 * The owner's own CLI defaults (2026-11-13, shared/cli-defaults.ts): the model and effort each CLI uses when nothing is
 * named, so a new agent starts on what his CLI would use and a turn with no effort chosen runs at his CLI's.
 *
 * Read only, at most a megabyte, never written, logged, kept or sent anywhere; a missing, unreadable or malformed file is
 * "none". Only the keys named below are taken, and only values that look like a model id or an effort; nothing else in
 * these files is parsed into anything or returned (Claude Code's settings file can hold environment values, Codex's and
 * Grok's config.toml keys of other kinds: none of it is touched).
 *
 * - Claude Code: its user settings file (<CLAUDE_CONFIG_DIR or ~/.claude>/settings.json): `model`, `effortLevel`, and the
 *   `effortLevel` of each entry of `modelSettings` (where its /effort saves the level for one model).
 * - Codex: its config.toml's top-level `model` and `model_reasoning_effort` (what the legacy picker's codexDefaults read).
 * - Grok: its config.toml's `[models]` `default` and `default_reasoning_effort` (its configuration guide), else the model
 *   its own model list marks "(default)".
 * - agy: its settings.json's `model` (the file Nebula's rules are read from; its effort is a variant of the model).
 * - Cursor: no file; the model its `--list-models` marks "(current)", else "(default)".
 * - Local: none (Strata has no CLI; Hermes' first row is already "your Hermes default").
 */
export interface CliDefaultSources { claude?: string; codex?: string; grok?: string; antigravity?: string }
/** What a CLI's settings name, as written there (a Claude alias such as "opus" included). */
export interface OwnerDefaults { model?: string; effort?: string; efforts?: Record<string, string> }

/** The real files, for the real service only (app.ts); any other service gets none or stand-ins, never these. */
export function realCliDefaultSources(codexHome: string, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): CliDefaultSources {
  return {
    claude: path.join(path.resolve(env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude')), 'settings.json'),
    codex: path.join(codexHome, 'config.toml'),
    grok: path.join(path.resolve(env.GROK_HOME?.trim() || path.join(home, '.grok')), 'config.toml'),
    antigravity: antigravityPaths(home).settings,
  };
}

const MAX_BYTES = 1 << 20;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,199}$/;
const EFFORT = /^[a-z]{2,20}$/;
const modelOf = (v: unknown): string | undefined => (typeof v === 'string' && MODEL.test(v.trim()) ? v.trim() : undefined);
const effortOf = (v: unknown): string | undefined => (typeof v === 'string' && EFFORT.test(v.trim().toLowerCase()) ? v.trim().toLowerCase() : undefined);
const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const tidy = (d: OwnerDefaults): OwnerDefaults => ({ ...(d.model ? { model: d.model } : {}), ...(d.effort ? { effort: d.effort } : {}), ...(d.efforts && Object.keys(d.efforts).length ? { efforts: d.efforts } : {}) });

function readText(file: string | undefined): string | undefined {
  if (!file) return undefined;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_BYTES) return undefined;
    const text = fs.readFileSync(file, 'utf8');
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch { return undefined; }
}
function readJson(file: string | undefined): Record<string, unknown> | undefined {
  const text = readText(file); if (text === undefined) return undefined;
  try { return record(JSON.parse(text)); } catch { return undefined; }
}
/** A double-quoted string value of one key in a block of TOML (no table header inside it). */
const tomlString = (block: string, key: string): string | undefined => new RegExp(`^\\s*${key}\\s*=\\s*"([^"\\n]{1,200})"`, 'm').exec(block)?.[1];

/** Claude Code's user settings: `model`, `effortLevel` and `modelSettings.<model>.effortLevel` only. */
export function claudeSettingsDefaults(file: string | undefined): OwnerDefaults {
  const s = readJson(file); if (!s) return {};
  const efforts: Record<string, string> = {}, perModel = record(s.modelSettings);
  if (perModel) for (const key of Object.keys(perModel).slice(0, 64)) { const e = effortOf(record(perModel[key])?.effortLevel); if (e && modelOf(key)) efforts[key] = e; }
  return tidy({ model: modelOf(s.model), effort: effortOf(s.effortLevel), efforts });
}
/** Codex's config.toml: the top-level `model` and `model_reasoning_effort` (before its first table) only. */
export function codexConfigDefaults(file: string | undefined): OwnerDefaults {
  const text = readText(file); if (text === undefined) return {};
  const top = text.split(/^\s*\[/m)[0] ?? '';
  return tidy({ model: modelOf(tomlString(top, 'model')), effort: effortOf(tomlString(top, 'model_reasoning_effort')) });
}
/** Grok's config.toml: `default` and `default_reasoning_effort` of its `[models]` table only. */
export function grokConfigDefaults(file: string | undefined): OwnerDefaults {
  const text = readText(file); if (text === undefined) return {};
  const at = /^\s*\[models\]\s*(?:#.*)?$/m.exec(text); if (!at) return {};
  const rest = text.slice(at.index + at[0].length), block = rest.split(/^\s*\[/m)[0] ?? '';
  return tidy({ model: modelOf(tomlString(block, 'default')), effort: effortOf(tomlString(block, 'default_reasoning_effort')) });
}
/** agy's settings.json: `model` only. */
export function agySettingsDefaults(file: string | undefined): OwnerDefaults {
  return tidy({ model: modelOf(readJson(file)?.model) });
}

/** What the owner's CLI for this runtime names as its defaults, as written. Local and Cursor have no file. */
export function ownerDefaults(provider: Backend, sources: CliDefaultSources): OwnerDefaults {
  return provider === 'claude' ? claudeSettingsDefaults(sources.claude) : provider === 'codex' ? codexConfigDefaults(sources.codex) : provider === 'grok' ? grokConfigDefaults(sources.grok) : provider === 'antigravity' ? agySettingsDefaults(sources.antigravity) : {};
}

/** Whether a setting's model name means this row: its id, one of its aliases, or (Claude Code's keying) the id without a
 * "[1m]" or dated suffix. */
export function namesRow(name: string, row: Pick<RuntimeModel, 'id' | 'aliases'>): boolean {
  const base = (id: string) => id.replace(/\[1m\]$/i, '').replace(/-\d{8}$/, '');
  return row.id === name || !!row.aliases?.includes(name) || base(row.id) === name;
}

/**
 * The defaults the page is given with a catalog: the model only when the catalog lists it (matched by id or alias; else the
 * row the runtime's own list marks), and each per-model effort by the row it names. Undefined for Local, or when nothing
 * is known.
 */
export function resolveCliDefaults(provider: Backend, raw: OwnerDefaults, rows: readonly RuntimeModel[]): CliDefaults | undefined {
  const cli = DEFAULTS_CLI[provider]; if (!cli) return undefined;
  const named = raw.model ? rows.find((r) => r.id === raw.model) ?? rows.find((r) => namesRow(raw.model!, r)) : undefined;
  const model = named?.id ?? rows.find((r) => r.cliDefault)?.id;
  const efforts: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw.efforts ?? {})) for (const r of rows) if (namesRow(key, r) && !efforts[r.id]) efforts[r.id] = value;
  // a per-model effort for a model the catalog does not list (or before it is listed) is kept by its own name
  for (const [key, value] of Object.entries(raw.efforts ?? {})) if (!rows.some((r) => namesRow(key, r))) efforts[key] = value;
  return { cli, ...(model ? { model } : {}), ...(raw.effort ? { effort: raw.effort } : {}), ...(Object.keys(efforts).length ? { efforts } : {}) };
}

/** His default effort for a turn on this model (a per-model one first), with the model as the agent names it: an id or an
 * alias, matched through the rows when they are known. */
export function ownerEffortFor(raw: OwnerDefaults, model: string, rows: readonly RuntimeModel[] = []): string | undefined {
  const row = rows.find((r) => r.id === model) ?? rows.find((r) => namesRow(model, r));
  for (const [key, value] of Object.entries(raw.efforts ?? {})) if (key === model || namesRow(key, row ?? { id: model })) return value;
  return raw.effort;
}
