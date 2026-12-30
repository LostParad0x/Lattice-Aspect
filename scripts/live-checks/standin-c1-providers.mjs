// Deterministic stand-in Claude & Codex CLIs for rehearsing LIVE-CHECK-C1-RUNTIME-HOST-RESTART
// against the real packaged Lattice Aspect v2 app (zero network, zero real provider calls,
// zero writes to ~/.claude or ~/.codex). Written strictly inside the run's marker-verified temp folder.

import fs from 'node:fs';
import path from 'node:path';

const STANDIN_CODEX_CONTRACT = {
  requests: {
    initialize: { params: ['clientInfo.name', 'clientInfo.title', 'clientInfo.version', 'capabilities.experimentalApi', 'capabilities.requestAttestation'], response: ['userAgent'] },
    'account/read': { params: ['refreshToken'], response: ['requiresOpenaiAuth', 'account.type=chatgpt|apiKey', 'account.planType'] },
    'account/rateLimits/read': { responseType: 'v2/GetAccountRateLimitsResponse', response: ['rateLimits.primary.usedPercent', 'rateLimits.primary.windowDurationMins', 'rateLimits.primary.resetsAt', 'rateLimits.secondary', 'rateLimits.planType', 'rateLimits.rateLimitReachedType'] },
    'model/list': { params: ['limit', 'cursor'], response: ['data.id', 'data.model', 'data.displayName', 'data.supportedReasoningEfforts.reasoningEffort', 'data.supportedReasoningEfforts.description', 'data.inputModalities', 'nextCursor'] },
    'config/read': { params: ['cwd', 'includeLayers'], response: ['config', 'origins', 'layers'] },
    'configRequirements/read': { responseType: 'v2/ConfigRequirementsReadResponse', response: ['requirements'] },
    'plugin/installed': { params: ['cwds'], response: ['marketplaces.name', 'marketplaces.plugins.id', 'marketplaces.plugins.name', 'marketplaces.plugins.installed', 'marketplaces.plugins.enabled', 'marketplaceLoadErrors'] },
    'skills/list': { params: ['cwds', 'forceReload'], response: ['data.cwd', 'data.skills.name', 'data.skills.enabled', 'data.errors'] },
    'hooks/list': { params: ['cwds'], response: ['data.cwd', 'data.hooks', 'data.errors', 'data.warnings'] },
    'mcpServerStatus/list': { params: ['limit', 'cursor', 'detail=toolsAndAuthOnly', 'threadId'], response: ['data.name', 'data.runtimeStatus=disabled|connected', 'data.tools', 'data.resources', 'data.resourceTemplates', 'data.toolsError', 'nextCursor'] },
    'experimentalFeature/list': { params: ['threadId', 'limit', 'cursor'], response: ['data.name', 'data.enabled', 'data.stage=removed', 'nextCursor'] },
    'app/installed': { params: ['threadId', 'forceRefresh'], response: ['apps', 'apps.callable'] },
    'thread/read': { params: ['threadId', 'includeTurns'], response: ['thread.id', 'thread.status.type=active'] },
    'thread/turns/list': { params: ['threadId', 'limit', 'cursor', 'sortDirection=desc', 'itemsView=summary'], response: ['data.id', 'data.status=completed|failed|interrupted', 'data.items', 'nextCursor'] },
    'thread/items/list': { params: ['threadId', 'limit', 'cursor', 'sortDirection=desc'], response: ['data', 'nextCursor'] },
    'thread/start': { params: ['model', 'modelProvider', 'cwd', 'approvalPolicy=on-request|never', 'approvalsReviewer=user', 'sandbox=read-only|workspace-write|danger-full-access', 'permissions', 'developerInstructions', 'config', 'dynamicTools'], response: ['thread.id', 'thread.parentThreadId', 'thread.forkedFromId', 'model', 'modelProvider', 'sandbox.type=workspaceWrite|readOnly|dangerFullAccess', 'sandbox.networkAccess', 'sandbox.writableRoots', 'sandbox.excludeTmpdirEnvVar', 'sandbox.excludeSlashTmp', 'approvalPolicy=on-request|never', 'approvalsReviewer=user', 'activePermissionProfile.id', 'runtimeWorkspaceRoots'] },
    'thread/resume': { params: ['threadId', 'excludeTurns', 'model', 'modelProvider', 'cwd', 'approvalPolicy=on-request|never', 'approvalsReviewer=user', 'sandbox=read-only|workspace-write|danger-full-access', 'permissions', 'developerInstructions', 'config'], response: ['thread.id', 'model', 'modelProvider', 'sandbox.type=workspaceWrite|readOnly|dangerFullAccess', 'sandbox.networkAccess', 'sandbox.writableRoots', 'sandbox.excludeTmpdirEnvVar', 'sandbox.excludeSlashTmp', 'approvalPolicy=on-request|never', 'approvalsReviewer=user', 'activePermissionProfile.id', 'runtimeWorkspaceRoots'] },
    'thread/name/set': { params: ['threadId', 'name'] },
    'thread/unsubscribe': { params: ['threadId'] },
    'thread/fork': { params: ['threadId', 'excludeTurns', 'attachToSource', 'threadSource', 'model', 'modelProvider', 'cwd', 'approvalPolicy=on-request|never', 'approvalsReviewer=user', 'sandbox=read-only|workspace-write|danger-full-access', 'permissions', 'developerInstructions', 'config'], response: ['thread.id', 'thread.ephemeral', 'thread.historyMode=paginated', 'thread.attachedToThreadId', 'thread.forkedFromId', 'thread.parentThreadId', 'model', 'modelProvider', 'sandbox.type=workspaceWrite|readOnly|dangerFullAccess', 'sandbox.networkAccess', 'sandbox.writableRoots', 'sandbox.excludeTmpdirEnvVar', 'sandbox.excludeSlashTmp', 'approvalPolicy=on-request|never', 'approvalsReviewer=user', 'activePermissionProfile.id', 'runtimeWorkspaceRoots'] },
    'turn/start': { params: ['threadId', 'input.type=text|localImage', 'input.text', 'input.path', 'clientUserMessageId', 'effort'], response: ['turn.id'] },
    'turn/interrupt': { params: ['threadId', 'turnId'] },
  },
  notifications: {
    'thread/started': ['thread.id', 'thread.parentThreadId', 'thread.agentNickname', 'thread.agentRole'],
    'thread/status/changed': [],
    'turn/started': ['turn.id'],
    'turn/completed': ['turn.id', 'turn.status=completed|failed|interrupted', 'turn.error.message'],
    'turn/plan/updated': ['turnId', 'plan', 'explanation'],
    'item/started': ['threadId', 'turnId', 'item.id', 'item.type=agentMessage|userMessage|fileChange|collabAgentToolCall', 'item.command', 'item.tool', 'item.receiverThreadIds'],
    'item/completed': ['threadId', 'turnId', 'item.id', 'item.type=agentMessage|userMessage|fileChange|collabAgentToolCall', 'item.text', 'item.changes.path', 'item.status=failed|declined', 'item.exitCode', 'item.command', 'item.tool', 'item.receiverThreadIds'],
    'item/agentMessage/delta': ['itemId', 'turnId', 'delta'],
    'serverRequest/resolved': ['requestId'],
    'account/rateLimits/updated': [],
    'thread/tokenUsage/updated': [],
    'model/rerouted': ['fromModel', 'toModel'],
    error: ['error.message'],
    'mcpServer/startupStatus/updated': ['name', 'status=starting|ready|failed|cancelled', 'error'],
    warning: ['message'],
    configWarning: ['summary', 'details'],
  },
  serverRequests: {
    'item/commandExecution/requestApproval': { params: ['threadId', 'turnId', 'itemId', 'command', 'reason', 'cwd'], response: ['decision=accept|decline|cancel'] },
    'item/fileChange/requestApproval': { params: ['threadId', 'turnId', 'itemId', 'reason'], response: ['decision=accept|decline|cancel'] },
    'item/permissions/requestApproval': { params: ['threadId', 'turnId', 'itemId', 'permissions', 'reason', 'cwd'], response: ['permissions', 'scope=turn'] },
    'item/tool/requestUserInput': { params: ['threadId', 'turnId', 'itemId', 'questions.id', 'questions.question', 'questions.isSecret', 'questions.options.label'], response: ['answers'] },
    'item/tool/call': { params: ['threadId', 'turnId', 'callId', 'tool', 'namespace', 'arguments'], response: ['contentItems', 'success'] },
    'mcpServer/elicitation/request': { params: ['threadId', 'turnId', 'serverName', 'mode=form|url', 'message', 'requestedSchema', 'url', 'elicitationId', '_meta'], response: ['action=accept|decline|cancel', 'content', '_meta'] },
  },
};

function buildStandinCodexSchema() {
  const v2 = {};
  const unions = { ClientRequest: [], ServerNotification: [], ServerRequest: [] };
  const shape = (entries = []) => {
    const root = { type: 'object', properties: {} };
    for (const entry of entries) {
      const [where, wanted] = entry.split('=');
      const parts = where.split('.');
      let node = root;
      parts.forEach((part, i) => {
        node.properties ??= {};
        node = node.properties[part] ??= {};
        if (i === parts.length - 1 && wanted) {
          node.enum = [...new Set([...(node.enum ?? []), ...wanted.split('|')])];
        }
      });
    }
    return root;
  };
  let n = 0;
  const add = (union, method, params, response, responseType) => {
    const name = `M${n++}`;
    const hasParams = !!params && !responseType;
    if (hasParams) v2[`${name}Params`] = shape(params);
    if (response) {
      const type = responseType ? responseType.replace(/^v2\//, '') : `${name}Response`;
      v2[type] = shape(response);
    }
    unions[union].push({
      type: 'object',
      properties: {
        method: { enum: [method], type: 'string' },
        ...(hasParams ? { params: { $ref: `#/definitions/v2/${name}Params` } } : {}),
      },
    });
  };
  for (const [method, entry] of Object.entries(STANDIN_CODEX_CONTRACT.requests)) {
    add('ClientRequest', method, entry.params ?? [], entry.response, entry.responseType);
  }
  for (const [method, paths] of Object.entries(STANDIN_CODEX_CONTRACT.notifications)) {
    add('ServerNotification', method, paths);
  }
  for (const [method, entry] of Object.entries(STANDIN_CODEX_CONTRACT.serverRequests)) {
    add('ServerRequest', method, entry.params ?? [], entry.response ?? []);
  }
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'CodexAppServerProtocol',
    definitions: {
      ...Object.fromEntries(Object.entries(unions).map(([k, list]) => [k, { oneOf: list }])),
      v2,
    },
  };
}

function npmStyleCmdShim(entryBasename) {
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    'IF EXIST "%dp0%\\node.exe" (SET "_prog=%dp0%\\node.exe") ELSE (SET "_prog=node")',
    `"%_prog%"  "%dp0%\\${entryBasename}" %*`,
    'ENDLOCAL',
    'EXIT /b %errorlevel%',
  ].join('\r\n') + '\r\n';
}

const STANDIN_CLAUDE_SOURCE = `import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write('2.1.290 (Claude Code)\\n');
  process.exit(0);
}
if (argv[0] === 'auth' && argv[1] === 'status') {
  process.stdout.write(JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
  }) + '\\n');
  process.exit(0);
}
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write([
    'Usage: claude [options]',
    '  --restricted',
    '  --safe-mode',
    '  --disable-slash-commands',
    '  --chrome',
    '  --strict-mcp-config',
    '  --setting-sources <sources>',
    '  --permission-mode <mode>',
    '  --permission-prompts <mode>',
    '  --tools <tools>',
    '  --disallowedTools <tools>',
  ].join('\\n') + '\\n');
  process.exit(0);
}

const arg = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const allowed = (arg('--allowedTools') ?? arg('--tools') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const SESSION = arg('--resume') || randomUUID();
// The SDK passes its in-process names at initialize, but the external context bridge
// is in the inline CLI config. Simulate only a supplied bridge. Never open a config
// file, connect to it, echo its arguments or claim any unrelated server is available.
let servers = [];
const hasContext = (() => {
  try {
    const bridge = JSON.parse(arg('--mcp-config') ?? '{}')?.mcpServers?.agentic_context;
    return !!bridge && typeof bridge === 'object' && !Array.isArray(bridge);
  } catch { return false; }
})();
let seq = 0;
let initSent = false;
let activeTurn = null;
const waiting = new Map();

const send = (m) => { try { process.stdout.write(JSON.stringify(m) + '\\n'); } catch { /* stdout closed */ } };
const control = (id, response) => send({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
const msg = (m) => send({ uuid: randomUUID(), session_id: SESSION, parent_tool_use_id: null, ...m });
const probe = (request) => new Promise((resolve) => {
  const id = 'cli_' + String(++seq);
  waiting.set(id, resolve);
  send({ type: 'control_request', request_id: id, request });
});
const startMsg = (id) => msg({ type: 'stream_event', event: { type: 'message_start', message: { id, type: 'message', role: 'assistant', content: [] } } });
const startBlock = () => msg({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
const textDelta = (delta) => msg({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } } });
const assistantMsg = (id, content) => msg({
  type: 'assistant',
  message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } },
});
const resultMsg = (uuid, extra = {}) => msg({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: '',
  user_message_uuid: uuid,
  num_turns: 1,
  duration_ms: 1,
  duration_api_ms: 1,
  total_cost_usd: 0,
  usage: { input_tokens: 1, output_tokens: 1 },
  ...extra,
});

async function runTurn(uuid, said) {
  if (!initSent) {
    initSent = true;
    msg({
      type: 'system',
      subtype: 'init',
      cwd: process.cwd(),
      model: 'claude-sonnet-4-5',
      permissionMode: 'default',
      apiKeySource: 'none',
      tools: allowed.length ? allowed : ['Read', 'Edit', 'Write'],
      mcp_servers: servers.map(name => ({ name, status: 'connected', source: 'dynamic' })),
      plugins: [],
      slash_commands: [],
      skills: [],
      agents: [],
    });
  }
  const preMatch = /C1_CLAUDE_PRE_[A-Za-z0-9_-]+/.exec(said);
  const lineMatch = /line 2: trial [A-Za-z0-9_-]+/.exec(said);
  const marker = preMatch ? preMatch[0] : 'C1_CLAUDE_PRE_STANDIN';
  const expectedLine = lineMatch ? lineMatch[0] : 'line 2: trial standin';
  const targetFile = path.join(process.cwd(), 'sample.txt');

  activeTurn = { uuid, aborted: false };
  startMsg('m_pre');
  startBlock();
  textDelta(marker + '\\n');
  assistantMsg('m_pre', [{ type: 'text', text: marker + '\\n' }]);

  const oldContent = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, 'utf8') : 'line 1: initial\\n';
  const nextContent = oldContent.endsWith('\\n') ? oldContent + expectedLine + '\\n' : oldContent + '\\n' + expectedLine + '\\n';
  const decision = await probe({
    subtype: 'can_use_tool',
    tool_name: 'Edit',
    input: {
      file_path: targetFile,
      old_string: oldContent.trimEnd(),
      new_string: nextContent.trimEnd(),
    },
    tool_use_id: 'tu_c1_edit_1',
  });
  if (!activeTurn || activeTurn.aborted) return;

  const allowedDecision = decision?.subtype === 'success' && decision?.response?.behavior === 'allow';
  if (allowedDecision) {
    fs.writeFileSync(targetFile, nextContent, 'utf8');
    startMsg('m_post');
    startBlock();
    textDelta('Edited sample.txt with ' + expectedLine + '.');
    assistantMsg('m_post', [{ type: 'text', text: 'Edited sample.txt with ' + expectedLine + '.' }]);
    activeTurn = null;
    resultMsg(uuid, { result: marker + '\\nEdited sample.txt with ' + expectedLine + '.' });
  } else {
    startMsg('m_denied');
    startBlock();
    textDelta('Edit permission was denied.');
    assistantMsg('m_denied', [{ type: 'text', text: 'Edit permission was denied.' }]);
    activeTurn = null;
    resultMsg(uuid, { result: 'Edit permission was denied.' });
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_response') {
    const w = waiting.get(m.response?.request_id);
    waiting.delete(m.response?.request_id);
    w?.(m.response);
    return;
  }
  if (m.type === 'control_request') {
    const r = m.request ?? {};
    const id = m.request_id;
    switch (r.subtype) {
      case 'initialize':
        servers = [...new Set([...(Array.isArray(r.sdkMcpServers) ? r.sdkMcpServers.filter(n => typeof n === 'string') : []), ...(hasContext ? ['agentic_context'] : [])])];
        return control(id, {
          commands: [],
          agents: [],
          output_style: 'default',
          available_output_styles: ['default'],
          models: [{
            value: 'claude-sonnet-4-5',
            resolvedModel: 'claude-sonnet-4-5',
            displayName: 'Claude Sonnet 4.5 (Stand-in)',
            description: 'Stand-in Claude model',
            supportedEffortLevels: ['low', 'medium', 'high'],
          }],
          account: { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'none' },
        });
      case 'get_hooks_listing':
        return control(id, {
          events: [],
          hooks: [],
          policy: { disabledByPolicy: false, managedOnly: false, pluginOnly: false, allDisabled: false, policyHookCount: 0 },
          safeMode: { managedHooksStillApply: false },
        });
      case 'get_context_usage':
        return control(id, {
          model: 'claude-sonnet-4-5',
          memoryFiles: [],
          mcpTools: [],
          systemTools: [],
          deferredBuiltinTools: [],
          agents: [],
          skills: { totalSkills: 0, includedSkills: 0, tokens: 0, skillFrontmatter: [] },
          slashCommands: { totalCommands: 0, includedCommands: 0, tokens: 0 },
        });
      case 'mcp_status':
        return control(id, { mcpServers: servers.map(name => ({ name, status: 'connected', tools: [] })) });
      case 'interrupt': {
        control(id, {});
        if (activeTurn) {
          activeTurn.aborted = true;
          const u = activeTurn.uuid;
          activeTurn = null;
          for (const [reqId, resolve] of waiting) {
            waiting.delete(reqId);
            resolve({ subtype: 'success', response: { behavior: 'deny', message: 'Interrupted' } });
          }
          resultMsg(u, { terminal_reason: 'aborted_streaming' });
        }
        return;
      }
      default:
        return control(id, {});
    }
  }
  if (m.type === 'user') {
    const content = m.message?.content;
    const said = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('\\n')
        : '';
    void runTurn(m.uuid || randomUUID(), said);
  }
});
rl.on('close', () => process.exit(0));
`;

const STANDIN_CODEX_SOURCE = `import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { clearInterval, setInterval } from 'node:timers';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
if (argv.includes('--version') || argv.includes('-V')) {
  process.stdout.write('codex-cli 0.167.0\\n');
  process.exit(0);
}
if (argv.includes('generate-json-schema')) {
  const outIdx = argv.indexOf('--out');
  const outDir = outIdx >= 0 ? argv[outIdx + 1] : undefined;
  if (!outDir) {
    process.stderr.write('missing --out argument\\n');
    process.exit(2);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const schemaSrc = path.join(path.dirname(fileURLToPath(import.meta.url)), 'codex-schema.json');
  fs.copyFileSync(schemaSrc, path.join(outDir, 'codex_app_server_protocol.schemas.json'));
  process.exit(0);
}
if (argv.includes('agents')) {
  process.stdout.write('[]\\n');
  process.exit(0);
}
if (argv.includes('debug') && argv.includes('models')) {
  process.stdout.write(JSON.stringify({ models: [{ slug: 'gpt-5.4', multi_agent_version: 'v2' }] }) + '\\n');
  process.exit(0);
}

// Parse -c key=value launch args matching codex-access.ts permissionLaunchArgs
const config = {
  notify: [],
  mcp_servers: {},
  windows: {},
  permissions: {},
};
let defaultPermissions;
function parseTomlInlineTable(raw) {
  const inner = raw.trim().replace(/^\\{/, '').replace(/\\}$/, '').trim();
  const out = {};
  if (!inner) return out;
  const re = /("(?:[^"\\\\]|\\\\.)*"|[A-Za-z0-9_:-]+)\\s*=\\s*("(?:[^"\\\\]|\\\\.)*"|true|false|-?\\d+)/g;
  let m;
  while ((m = re.exec(inner)) !== null) {
    const k = m[1].startsWith('"') ? JSON.parse(m[1]) : m[1];
    const vRaw = m[2];
    const v = vRaw.startsWith('"') ? JSON.parse(vRaw) : vRaw === 'true' ? true : vRaw === 'false' ? false : Number(vRaw);
    out[k] = v;
  }
  return out;
}
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] !== '-c' || i + 1 >= argv.length) continue;
  const pair = argv[i + 1];
  i += 1;
  const eq = pair.indexOf('=');
  if (eq <= 0) continue;
  const key = pair.slice(0, eq).trim();
  const valRaw = pair.slice(eq + 1).trim();
  if (key === 'windows.sandbox') {
    config.windows.sandbox = valRaw.startsWith('"') ? JSON.parse(valRaw) : valRaw;
  } else if (key === 'default_permissions') {
    defaultPermissions = valRaw.startsWith('"') ? JSON.parse(valRaw) : valRaw;
    config.default_permissions = defaultPermissions;
  } else {
    const permMatch = /^permissions\\.([^.]+)\\.(filesystem|network)$/.exec(key);
    if (permMatch) {
      const profName = permMatch[1];
      const field = permMatch[2];
      config.permissions[profName] = config.permissions[profName] || {};
      config.permissions[profName][field] = parseTomlInlineTable(valRaw);
    }
  }
}

const send = (msg) => { try { process.stdout.write(JSON.stringify(msg) + '\\n'); } catch { /* stdout closed */ } };
const THREAD = 'thread-standin-c1-' + String(process.pid);
let turns = 0;
let active = null;
let standardWriteConfig;
let contextServer;

const STANDIN_ENABLED_FEATURES = [
  'shell_tool',
  'unified_exec',
  'write_stdin_approval',
  'enable_request_compression',
  'skip_host_skill_discovery',
  'code_mode_host',
];
const STANDIN_DISABLED_FEATURES = [
  'multi_agent',
  'collab',
  'apps',
  'plugins',
  'browser_use',
  'computer_use',
  'js_repl',
  'hooks',
  'view_image',
  'daemon_auto_start',
  'remote_control',
  'memories',
  'skill_mcp_dependency_install',
  'workspace_dependencies',
  'codex_apps_mcp_2026_07_28',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'network_proxy',
  'windows_sandbox_service',
  'secret_auth_storage',
  'guardian_approval',
];

function startStreamingTurn(threadId, turnId, text) {
  const preMatch = /C1_CODEX_PRE_[A-Za-z0-9_-]+/.exec(text);
  const marker = preMatch ? preMatch[0] : 'C1_CODEX_PRE_STANDIN';
  const countMatch = /from\\s+1\\s+to\\s+(\\d+)/i.exec(text);
  const parsedCount = countMatch ? Number(countMatch[1]) : 400;
  const maxLines = Number.isInteger(parsedCount) ? Math.min(600, Math.max(200, parsedCount)) : 400;
  const itemId = 'msg_' + turnId;
  const note = (method, params) => send({ method, params: { threadId, turnId, ...params } });
  let lineNum = 1;
  let fullText = marker + '\\n1. Stand-in code-review check line 1.\\n';

  const finish = (status) => {
    if (active && active.turnId === turnId) {
      clearInterval(active.timer);
      active = null;
    }
    if (status === 'completed') {
      note('item/completed', { item: { id: itemId, type: 'agentMessage', text: fullText } });
    }
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status, items: [], error: null } } });
  };

  note('turn/started', { turn: { id: turnId } });
  note('item/started', { item: { id: itemId, type: 'agentMessage' } });
  note('item/agentMessage/delta', { itemId, delta: fullText });

  const timer = setInterval(() => {
    lineNum += 1;
    if (lineNum > maxLines) {
      finish('completed');
      return;
    }
    const chunk = String(lineNum) + '. Stand-in code-review check line ' + String(lineNum) + '.\\n';
    fullText += chunk;
    note('item/agentMessage/delta', { itemId, delta: chunk });
  }, 250);

  active = { threadId, turnId, timer, finish };
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  const reply = (result) => send({ id: m.id, result });
  const refuse = (message) => send({ id: m.id, error: { code: -32600, message } });

  switch (m.method) {
    case 'initialize':
      return reply({ userAgent: 'codex-cli/0.167.0', platformFamily: 'windows', platformOs: 'windows' });
    case 'account/read':
      return reply({ account: { type: 'chatgpt', email: null, planType: 'pro' }, requiresOpenaiAuth: true });
    case 'account/rateLimits/read':
      return reply({
        ordinaryUsageAllowed: true,
        rateLimits: {
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1762400000 },
          secondary: null,
          planType: 'pro',
          rateLimitReachedType: null,
        },
      });
    case 'config/read':
      return reply({ config: standardWriteConfig ? structuredClone(standardWriteConfig) : config, origins: {}, layers: [] });
    case 'configRequirements/read':
      return reply({ requirements: null });
    case 'hooks/list':
      return reply({ data: [{ cwd: process.cwd(), hooks: [], warnings: [], errors: [] }] });
    case 'plugin/installed':
      return reply({ marketplaces: [], marketplaceLoadErrors: [] });
    case 'skills/list':
      return reply({ data: [{ cwd: process.cwd(), skills: [], errors: [] }] });
    case 'app/installed':
      return reply({ apps: [] });
    case 'model/list':
      return reply({
        data: [{
          id: 'gpt-5.4',
          model: 'gpt-5.4',
          displayName: 'GPT-5.4 (Stand-in)',
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium' }],
          inputModalities: ['text', 'image'],
        }],
        nextCursor: null,
      });
    case 'mcpServerStatus/list':
      return reply({
        data: contextServer
          ? [{
            name: 'agentic_context',
            runtimeStatus: 'connected',
            tools: { read_context: { name: 'read_context' }, search_context: { name: 'search_context' } },
            toolsError: null,
            resources: [],
            resourceTemplates: [],
            authStatus: 'unsupported',
          }]
          : [],
        nextCursor: null,
      });
    case 'experimentalFeature/list':
      return reply({
        data: [
          ...STANDIN_ENABLED_FEATURES.map((name) => ({ name, enabled: true })),
          ...STANDIN_DISABLED_FEATURES.map((name) => ({ name, enabled: false })),
        ],
        nextCursor: null,
      });
    case 'thread/read':
      return reply({
        thread: {
          id: m.params?.threadId ?? THREAD,
          status: { type: active ? 'active' : 'notLoaded' },
          turns: [],
        },
      });
    case 'thread/turns/list':
      return reply({ data: [], nextCursor: null });
    case 'thread/items/list':
      return reply({ data: [], nextCursor: null });
    case 'thread/name/set':
    case 'thread/unsubscribe':
      return reply({});
    case 'thread/start':
      if (m.params?.historyMode) return reply({ thread: { id: 'standin-source', historyMode: 'paginated', ephemeral: false } });
      // fall through
    case 'thread/fork':
    case 'thread/resume': {
      standardWriteConfig = m.params?.permissions === 'agentic-os-standard-write' ? m.params.config : undefined;
      contextServer = m.params?.config?.mcp_servers?.agentic_context;
      const permId = m.params?.permissions;
      const networkAccess = permId
        ? !!m.params?.config?.permissions?.[permId]?.network?.enabled
        : m.params?.config?.sandbox_workspace_write?.network_access === true;
      const sandboxType = (m.params?.sandbox === 'read-only' || permId === 'agentic-os-standard-read')
        ? 'readOnly'
        : 'workspaceWrite';
      return reply({
        thread: {
          id: m.method === 'thread/resume' ? m.params.threadId : THREAD,
          status: { type: 'idle' },
          historyMode: 'paginated', ephemeral: false,
          parentThreadId: null,
          attachedToThreadId: m.method === 'thread/fork' && m.params.attachToSource ? m.params.threadId : null,
          forkedFromId: m.method === 'thread/fork' ? m.params.threadId : null,
          turns: [],
        },
        model: m.params?.model ?? 'gpt-5.4',
        modelProvider: 'openai',
        activePermissionProfile: permId
          ? { id: permId, extends: null }
          : (defaultPermissions ? { id: defaultPermissions, extends: null } : null),
        sandbox: {
          type: sandboxType,
          networkAccess,
          writableRoots: [process.cwd()],
          excludeTmpdirEnvVar: true,
          excludeSlashTmp: true,
        },
        approvalPolicy: m.params?.approvalPolicy ?? 'on-request',
        approvalsReviewer: 'user',
        runtimeWorkspaceRoots: [process.cwd()],
      });
    }
    case 'turn/start': {
      const turnId = 'turn-' + String(++turns);
      const threadId = m.params?.threadId ?? THREAD;
      const input = Array.isArray(m.params?.input) ? m.params.input : [];
      const text = input.map((item) => (item && typeof item.text === 'string' ? item.text : '')).join('\\n');
      reply({ turn: { id: turnId, status: 'inProgress', items: [], error: null } });
      startStreamingTurn(threadId, turnId, text);
      return;
    }
    case 'turn/interrupt': {
      reply({});
      if (active && (!m.params?.turnId || active.turnId === m.params.turnId)) {
        active.finish('interrupted');
      }
      return;
    }
    default:
      return refuse('unknown method ' + String(m.method));
  }
});
rl.on('close', () => {
  if (active) clearInterval(active.timer);
  process.exit(0);
});
`;

/**
 * Writes deterministic stand-in Claude & Codex scripts and npm-style `.cmd` wrappers strictly inside `binDir`.
 * Used exclusively by `--stand-in` rehearsal and Vitest unit tests (zero network, zero real CLI invocations).
 */
export function writeStandinC1Providers(binDir) {
  fs.mkdirSync(binDir, { recursive: true });
  const claudeEntry = path.join(binDir, 'standin-claude.mjs');
  const claudeCmd = path.join(binDir, 'standin-claude.cmd');
  const codexEntry = path.join(binDir, 'standin-codex.mjs');
  const codexCmd = path.join(binDir, 'standin-codex.cmd');
  const codexSchema = path.join(binDir, 'codex-schema.json');

  fs.writeFileSync(claudeEntry, STANDIN_CLAUDE_SOURCE, 'utf8');
  fs.writeFileSync(claudeCmd, npmStyleCmdShim('standin-claude.mjs'), 'utf8');
  fs.writeFileSync(codexEntry, STANDIN_CODEX_SOURCE, 'utf8');
  fs.writeFileSync(codexCmd, npmStyleCmdShim('standin-codex.mjs'), 'utf8');
  fs.writeFileSync(codexSchema, JSON.stringify(buildStandinCodexSchema()), 'utf8');

  return {
    claudeEntry,
    claudeCmd,
    codexEntry,
    codexCmd,
    codexSchema,
  };
}
