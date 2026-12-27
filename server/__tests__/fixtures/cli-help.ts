/**
 * Help pages for the stand-in CLIs (2026-11-11, cli-checks.ts): written for the tests in the layout each real CLI prints
 * (measured on this PC that day: agy's one line per flag, on stderr; Grok's clap pages; cursor-agent's and Claude Code's
 * commander pages), listing what the adapters pass. Not copies of the real text. A stand-in drops an option from its page
 * with withoutOption, to stand in for a release that no longer has it.
 */
export const AGY_HELP = [
  'Usage of agy.exe:',
  '  --add-dir                       Add a directory to the workspace (repeatable) (default [])',
  '  --conversation                  Resume a previous conversation by its id',
  '  --dangerously-skip-permissions  Approve every tool request without asking',
  '  --disable-slash-commands        Turn off slash commands and skills in print mode',
  '  --effort                        Reasoning effort for this session (low|medium|high)',
  '  --input-format                  Input format for print mode (text, stream-json) (default text)',
  '  --mode                          Execution mode for this session (accept-edits, auto, plan)',
  '  --model                         Model for this session',
  '  --output-format                 Output format for print mode (text, json, stream-json) (default text)',
  '  -p                              Short alias for --print',
  '  --print                         Run one prompt without the interactive screen',
  '  --print-timeout                 Time limit for print mode (default 0s)',
  '  --sandbox                       Run with terminal restrictions',
  '  --settings                      Settings for this session only, as JSON or a file',
  '',
  'Available subcommands:',
  '  acp             Start the Agent Client Protocol server',
  '  models          List available models',
].join('\n');

export const GROK_HELP = [
  'Grok stand-in',
  '',
  'Usage: grok [OPTIONS] [PROMPT] [COMMAND]',
  '',
  'Options:',
  '      --deny <RULE>',
  '          Permission deny rule',
  '      --disable-web-search',
  '          Turn off web search and web fetch',
  '  -m, --model <MODEL>',
  '          Model to use',
  '      --permission-mode <MODE>',
  '          Permission mode [possible values: default, acceptEdits, auto, dontAsk, bypassPermissions, plan]',
  '      --sandbox <PROFILE>',
  '          Sandbox profile for files and network',
  '  -h, --help',
  '          Print help',
  '',
  'Commands:',
  '  agent   Run Grok without the interactive screen',
  '  models  List available models and exit',
].join('\n');

export const GROK_AGENT_HELP = [
  'Run Grok without the interactive screen',
  '',
  'Usage: grok agent [OPTIONS] [COMMAND]',
  '',
  'Commands:',
  '  stdio     Run the agent over stdio',
  '  headless  Run the agent over a relay',
  '',
  'Options:',
  '  -m, --model <MODEL>',
  '          Model to use',
  '      --reasoning-effort <EFFORT>',
  '          Reasoning effort for reasoning models',
  '      --no-leader',
  '          Start a new agent even when a leader runs',
  '  -h, --help',
  '          Print help',
].join('\n');

export const CURSOR_HELP = [
  'Usage: agent [options] [command] [prompt...]',
  '',
  'Options:',
  '  -v, --version               Print the version',
  '  -p, --print                 Print responses to the console (default: false)',
  '  --output-format <format>    Output format (only with --print): text |',
  '                              json | stream-json (default: "text")',
  '  --mode <mode>               Start in the given mode. (choices: "plan", "ask")',
  '  --resume [chatId]           Resume a session (default: false)',
  '  --model <model>             Model to use',
  '  --list-models               List available models and exit (default: false)',
  '  -f, --force                 Allow commands unless denied (default: false)',
  '  --sandbox <mode>            Turn sandbox mode on or off (choices: "enabled",',
  '                              "disabled")',
  '  --approve-mcps              Automatically approve all MCP servers (default: false)',
  '  --plugin-dir <path>         Load a local plugin directory (can be specified',
  '                              multiple times)',
  '  --add-dir <path>            Add an additional workspace root directory (can be',
  '                              specified multiple times)',
  '  --trust                     Trust the current workspace without asking (default: false)',
  '  --workspace <path-or-name>  Workspace folder to use',
  '  -h, --help                  Display help for command',
  '',
  'Commands:',
  '  models                      List available models',
  '  status|whoami [options]     View sign-in status',
].join('\n');

export const CLAUDE_HELP = [
  'Usage: claude [options] [command] [prompt]',
  '',
  'Options:',
  '  --chrome                              Turn on Claude in Chrome',
  '  --disable-slash-commands              Turn off skills',
  '  --disallowedTools, --disallowed-tools <tools...>',
  '                                        Tools to deny',
  '  --permission-mode <mode>              Permission mode for the session',
  '                                        (choices: "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan")',
  '  --permission-prompts <target>         Who answers permission prompts (choices: "host", "none")',
  '  --restricted                          Restricted mode',
  '  --safe-mode                           Start with customizations off',
  '  --setting-sources <sources>           Setting sources to load',
  '  --strict-mcp-config                   Only the MCP servers from --mcp-config',
  '  --tools <tools...>                    The tools available',
  '  -h, --help                            Display help for command',
].join('\n');

/** The page without one option's line (and the lines that continue its entry). */
export function withoutOption(help: string, option: string): string {
  const out: string[] = [];
  let skipping = -1;
  for (const line of help.split('\n')) {
    const indent = line.length - line.trimStart().length;
    if (skipping >= 0 && line.trim() && indent > skipping) continue;
    skipping = -1;
    if (line.trim().split(/[\s,]+/).slice(0, 3).includes(option)) { skipping = indent; continue; }
    out.push(line);
  }
  return out.join('\n');
}
