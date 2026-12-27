import { coded } from '../../lib/http.js';
import { runtimeEnvironment } from './runtime-environment.js';

export type CodexAuthRoute = { account: 'chatgpt' | 'apiKey'; modelProvider: 'openai' };
export function codexRoute(value: unknown): value is CodexAuthRoute {
  const v = value as CodexAuthRoute | undefined;
  return !!v && ['chatgpt', 'apiKey'].includes(v.account) && v.modelProvider === 'openai' && Object.keys(v).every(k => ['account', 'modelProvider'].includes(k));
}
export function codexEnvironment(source: NodeJS.ProcessEnv, route: CodexAuthRoute): NodeJS.ProcessEnv {
  if (!codexRoute(route)) throw coded('Choose an account in New agent. Press Use my ChatGPT sign-in for your plan, or choose An OpenAI API key.', 'FORBIDDEN');
  const env = runtimeEnvironment(source);
  if (route.account === 'apiKey' && source.OPENAI_API_KEY) env.OPENAI_API_KEY = source.OPENAI_API_KEY;
  return env;
}
/** v2/GetAccountResponse: credentials and email are neither inspected nor retained. No refresh/login. */
export function verifyCodexAccount(value: any, route: CodexAuthRoute): void {
  if (!codexRoute(route) || value?.requiresOpenaiAuth !== true || value.account?.type !== route.account || route.account === 'chatgpt' && typeof value.account.planType !== 'string') throw coded(route?.account === 'chatgpt' ? 'Codex could not confirm your ChatGPT sign-in. Run codex login in a terminal, select ChatGPT, then try again. Nothing was sent.' : 'Codex could not confirm the account you chose. Check the account in New agent and your Codex sign-in, then try again. Nothing was sent.', 'FORBIDDEN');
}

// The release a Codex reports is checked against what the adapter uses (codex-contract.ts), and its features by the rule in
// codex-features.ts (2026-11-10, the owner: "Pinning to one version is not a solution"); these two lists remain the restricted launch's.
export const REQUIRED_DISABLED_FEATURES = ['multi_agent', 'collab', 'apps', 'plugins', 'browser_use', 'computer_use', 'js_repl', 'image_generation'];
/** May be on or off: it only changes how an MCP approval reaches the user, and either way it still comes to them. */
export const OPTIONAL_FEATURES = ['tool_call_mcp_elicitation'];
/** allow (2026-10-30, tool grants): the user's own plugins or skills may stay enabled for an agent granted them. */
/** backendPlugins: exactly the plugins a browser or computer grant connects, and their own skills; nothing else of the user's. */
export function verifyCodexInventories(hooks: any, plugins: any, skills: any, cwd: string, allow: { plugins?: boolean; skills?: boolean; backendPlugins?: string[] } = {}): void {
  const backend = new Set(allow.backendPlugins ?? []), prefixes = [...backend].map(id => `${id.split('@')[0]}:`);
  const same = (value: unknown) => typeof value === 'string' && value.replace(/[\\/]+$/, '').toLowerCase() === cwd.replace(/[\\/]+$/, '').toLowerCase();
  if (!Array.isArray(hooks?.data) || !hooks.data.some((e: any) => same(e.cwd)) || hooks.data.some((e: any) => !Array.isArray(e.hooks) || !Array.isArray(e.errors) || e.errors.length || !Array.isArray(e.warnings) || e.warnings.length || e.hooks.some((h: any) => h.enabled !== false))) throw coded('A complete hook inventory with no enabled hooks, errors or warnings is required.', 'FORBIDDEN');
  if (!Array.isArray(plugins?.marketplaces) || !Array.isArray(plugins.marketplaceLoadErrors) || plugins.marketplaceLoadErrors.length || plugins.marketplaces.some((m: any) => !Array.isArray(m.plugins) || m.plugins.some((p: any) => typeof p.installed !== 'boolean' || typeof p.enabled !== 'boolean' || p.installed && p.enabled && !allow.plugins && !backend.has(typeof p.id === 'string' ? p.id : `${p.name}@${m.name}`)))) throw coded('Plugin installation/enabled state is missing or executable plugins remain enabled.', 'FORBIDDEN');
  if (!Array.isArray(skills?.data) || !skills.data.some((e: any) => same(e.cwd)) || skills.data.some((e: any) => !Array.isArray(e.skills) || !Array.isArray(e.errors) || e.errors.length)) throw coded('A complete skill inventory with no enabled skills or errors is required.', 'FORBIDDEN');
  // A name with a colon is a plugin's: the skills grant covers the user's own skills, the plugins grant or a backend covers these.
  const allowed = (s: any) => s.enabled === false || (typeof s.name === 'string' && s.name.includes(':') ? !!allow.plugins || prefixes.some(prefix => s.name.startsWith(prefix)) : !!allow.skills);
  const stray = skills.data.flatMap((e: any) => e.skills).filter((s: any) => !allowed(s)).map((s: any) => String(s.name ?? 'unnamed').slice(0, 80));
  if (stray.length) throw coded(`A complete skill inventory with no enabled skills or errors is required. Still on: ${stray.slice(0, 5).join(', ')}${stray.length > 5 ? ` and ${stray.length - 5} more` : ''}. No message was sent; sending again checks your Codex skills afresh.`, 'FORBIDDEN');
}
export function verifiedContextServer(value: any): boolean {
  return value?.name === 'agentic_context' && value.runtimeStatus === 'connected' && value.toolsError === null && value.tools && !Array.isArray(value.tools) && Object.keys(value.tools).length === 2 && ['read_context', 'search_context'].every(k => value.tools[k]?.name === k) && Array.isArray(value.resources) && value.resources.length === 0 && Array.isArray(value.resourceTemplates) && value.resourceTemplates.length === 0;
}
