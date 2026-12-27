/** Shared positive environment contract for owned runtimes, npm shims and their context bridge.
 * No proxy, provider route override, Node import option, shell init, or credential enters implicitly. */
export const PLATFORM_KEYS: ReadonlySet<string> = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL']);
export function runtimeEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) if (value !== undefined && PLATFORM_KEYS.has(key.toUpperCase())) env[key] = value;
  return env;
}

/** MCP launchers can merge an environment over their own. Explicit empty overrides prevent inherited
 * injection/routing values from reaching the bridge; no credential value is inspected or copied. */
export function contextBridgeEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const env = runtimeEnvironment(source) as Record<string, string>;
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'BASH_ENV', 'ENV', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) env[key] = '';
  if (source.TSX_TSCONFIG_PATH) env.TSX_TSCONFIG_PATH = source.TSX_TSCONFIG_PATH;
  return env;
}

/** Explicit injected fixture homes are test-only. The default production path never imports them. */
export function fixtureEnvironment(source: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  if (source) for (const key of ['AOS_FIXTURE_ROOT', 'AOS_EXPECT_ACTION', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) if (source[key]) env[key] = source[key];
  return env;
}
