import path from 'node:path';

/**
 * The runtime binary overrides `server/config.ts` reads, by `providers` key (2026-12-10, fail closed). The supervised
 * client passes each one the service was started with to the runtime host, and the host gives it the same precedence
 * over data/config.json, so both run the binary the app is configured with (in QA, the stand-in's).
 */
export const HOST_BINARY_ENV: Readonly<Record<string, string>> = {
  claudeBinary: 'AGENTIC_OS_CLAUDE_BIN',
  codexBinary: 'AGENTIC_OS_CODEX_BIN',
  antigravityBinary: 'AGENTIC_OS_AGY_BIN',
  grokBinary: 'AGENTIC_OS_GROK_BIN',
  opencodeBinary: 'AGENTIC_OS_OPENCODE_BIN',
  hermesBinary: 'AGENTIC_OS_HERMES_BIN',
};

export const HOST_BINARY_ENV_NAMES: readonly string[] = Object.values(HOST_BINARY_ENV);

/** Reproduce the service's subscription profile selection in the isolated host. Pass only its directory.
 * Resolve relative overrides at the service's working directory, before the host changes it. No sign-in
 * fields, extra provider settings or executable hooks belong in this overlay. */
export function hostRuntimeOverrides(source: NodeJS.ProcessEnv): Record<string, string> {
  const binaries = Object.fromEntries(HOST_BINARY_ENV_NAMES.filter(name => source[name]?.trim()).map(name => [name, source[name]!.trim()]));
  const dir = source.CLAUDE_CONFIG_DIR?.trim();
  const codex = source.CODEX_HOME?.trim();
  const grok = source.GROK_HOME?.trim();
  const hermes = source.HERMES_HOME?.trim();
  return { ...binaries, ...(dir ? { CLAUDE_CONFIG_DIR: path.resolve(dir) } : {}), ...(codex ? { CODEX_HOME: path.resolve(codex) } : {}),
    ...(grok ? { GROK_HOME: path.resolve(grok) } : {}),
    ...(hermes ? { HERMES_HOME: path.resolve(hermes) } : {}) };
}
