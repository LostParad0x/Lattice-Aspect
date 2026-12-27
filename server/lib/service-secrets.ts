/**
 * Keys only the service itself may use (2026-10-24): an owner sets them in the environment Agentic OS starts with, and no
 * program the service starts inherits them (provider CLIs, git, graph builds; terminals already drop every AGENTIC_OS_
 * variable, and managed runtimes start from an allowlist). One provider's key never reaches another provider's process.
 */
export const SERVICE_SECRET_VARS = ['AGENTIC_OS_CURSOR_API_KEY'] as const;

export function withoutServiceSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  // Windows environment names are case-insensitive, so every spelling goes
  for (const k of Object.keys(out)) if ((SERVICE_SECRET_VARS as readonly string[]).includes(k.toUpperCase())) delete out[k];
  return out;
}
