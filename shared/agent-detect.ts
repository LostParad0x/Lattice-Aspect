/**
 * Agents on this computer (2026-10-27): which AI coding agents are installed, how Agentic OS can work with each, and a
 * guided MCP setup for the ones it cannot run itself. Found from install folders and PATH only: nothing is started and
 * no sign-in file is opened.
 */

/** native: Agentic OS runs it as a managed agent. observed: its sessions are listed, not run. mcp: reachable only through the MCP gateway. */
export type AgentTier = 'native' | 'observed' | 'mcp';

/** How the agent's own MCP config file is laid out, when Agentic OS can write it. manual: no file it can safely write. */
export type McpConfigFormat = 'mcpServers-url' | 'mcpServers-serverUrl' | 'mcpServers-httpUrl' | 'mcpServers-http' | 'vscode-servers' | 'manual';

export interface DetectedAgent {
  id: string;
  name: string;
  tier: AgentTier;
  installed: boolean;
  /** What was found, in words (a folder or a command on PATH), or why nothing was. */
  evidence: string;
  /** For a native agent, the managed runtime the New managed agent form takes. */
  runtime?: 'claude' | 'codex' | 'antigravity' | 'grok';
  /** For MCP setup: where the agent's MCP config lives and how it is written. */
  mcp?: { format: McpConfigFormat; configPath?: string; configured: boolean; note?: string };
}

export interface GatewayState {
  /** The gateway answered on its loopback port (any HTTP reply counts; it refuses unauthenticated calls). */
  running: boolean;
  endpoint: string;
  /** The private folder for client credentials exists, so a credential can be issued. */
  registryReady: boolean;
  registryDir: string;
  detail: string;
  /** MCP server entry key written into external tool configs ('agentic-os' for v1, 'lattice-aspect' for v2). */
  serverName?: string;
}

export interface AgentScan {
  checkedAt: string;
  platform: string;
  agents: DetectedAgent[];
  gateway: GatewayState;
  /** The read-only gateway tools a setup may grant. Write tools are never granted from here. */
  tools: readonly string[];
}

export interface McpSetupRequest {
  tools: string[];
  hours: number;
  /** true: write the agent's config file (a backup is saved first). false: only issue the credential and return the snippet. */
  write: boolean;
}

export interface McpSetupResult {
  clientId: string;
  expiresAt: string;
  /** The config to add, with the token replaced by a placeholder, for showing on screen. */
  snippet: string;
  configPath?: string;
  written: boolean;
  backupPath?: string;
  /** Where the raw token was saved (inside the private credentials folder). It is never sent to the page. */
  tokenFile: string;
}
