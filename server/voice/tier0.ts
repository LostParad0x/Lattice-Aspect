/**
 * Tier 0 (2026-11-02, docs: the Live Voice plan, section 4): Agentic OS's own commands with no model. A small verb
 * grammar over the request a GPT-Live handoff carries, mapped onto the existing voice action catalog (actions.ts).
 * Targets stay as the owner said them: the actions resolve them, ask with the real options when a name is unclear and
 * never guess. Anything the grammar does not own returns null and goes to the next tier.
 */
export type Tier0Parse =
  | { kind: 'confirm' }
  | { kind: 'decline' }
  | { kind: 'action'; action: string; args: Record<string, unknown> };

export const PANEL_WORDS: Record<string, string> = {
  projects: 'projects', 'project list': 'projects', agents: 'agents', conversations: 'conversation', 'conversations list': 'conversation', chats: 'conversation', canvas: 'canvas', activity: 'activity', 'runs and activity': 'activity',
  notes: 'notes', tasks: 'tasks', memory: 'memory', graph: 'graph', map: 'graph', '3d map': 'graph', explorer: 'explorer', files: 'explorer',
  system: 'system', integrations: 'integrations', 'agent setup': 'agent-setup', voice: 'voice', 'voice settings': 'voice',
  // the panels added since (2026-11-23): each as the navigation names it, and the words said for it
  'local models': 'local-models', 'local model': 'local-models', models: 'local-models', 'image and video': 'local-media', 'images and videos': 'local-media', 'image and videos': 'local-media',
  'creative studio': 'local-media', studio: 'local-media', comfyui: 'local-media', 'comfy ui': 'local-media', issues: 'issues', 'issue list': 'issues', bugs: 'issues', releases: 'releases',
  'shared projects': 'shared-projects', usage: 'usage', 'theme studio': 'theme-studio', themes: 'theme-studio', knowledge: 'memory', 'vault changes': 'vault-changes', connections: 'connections',
  'new agent': 'new-managed', editor: 'editor', browser: 'browser', media: 'media', 'agents on this pc': 'agent-setup', 'change preview': 'changes',
  swarm: 'native-workspace', 'swarm workspace': 'native-workspace',
};

const STATUS_WORDS: Record<string, string> = {
  active: 'in-progress', 'in progress': 'in-progress', 'in-progress': 'in-progress', running: 'in-progress', open: 'todo', todo: 'todo', 'to do': 'todo', ready: 'todo',
  blocked: 'blocked', review: 'review', 'in review': 'review', paused: 'paused', done: 'done', finished: 'done', completed: 'done', proposed: 'proposed', cancelled: 'cancelled', canceled: 'cancelled',
};

const NUMBERS: Record<string, string> = { one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18', nineteen: '19', twenty: '20' };

/** Words that are never an agent's name in "what's X doing" or "stop X". */
const NOT_A_NAME = new Set(['me', 'us', 'it', 'this', 'that', 'everything', 'everyone', 'everybody', 'anything', 'something', 'talking', 'there', 'now', 'please', 'the', 'a', 'you', 'hermes']);

const YES = /^(?:yes|yeah|yep|yup|sure|ok|okay|do it|go ahead|go for it|confirm|confirmed|please do|sounds good|that's right|correct|send it|yes please)(?: (?:please|do it|go ahead|send it|thanks|thank you|confirm))*$/;
const NO = /^(?:no|nope|nah|cancel|cancel that|cancel it|don't|do not|never mind|nevermind|forget it|decline|no thanks|no thank you|don't do it|don't do that|scratch that|no wait|wait|hold on|not yet|stop)(?: (?:thanks|thank you|please|wait|not yet|hold on))*$/;

const NAV = /^(?:open|show me|show|go to|switch to|bring up|pull up|take me to|jump to|navigate to|change to|move to)\s+(?:up\s+)?(?:the |my |a |an )?(.+)$/;

export function normalize(text: string): string {
  let s = text.toLowerCase().replace(/[‘’]/g, "'").replace(/[.!?;"]+/g, ' ').replace(/\s*,\s*/g, ' ').replace(/\s+/g, ' ').trim();
  const lead = /^(?:ok|okay|hey|hi|um+|uh+|erm|so|well|alright|all right|right|and|now|then|actually|quick question|real quick|please|can you|could you|would you|will you|can we|could we|i want you to|i'd like you to|i need you to|i want to|i'd like to|go ahead and|let's|lets|try to|try and|just)\b\s*/;
  for (let prev = ''; prev !== s;) { prev = s; s = s.replace(lead, ''); }
  for (let prev = ''; prev !== s;) { prev = s; s = s.replace(/\s+(?:please|for me|now|right now|real quick|thanks|thank you)$/, ''); }
  // a word said twice in a row ("open open the canvas", the owner’s live call 2026-11-02) is said once
  return s.replace(/\b([\w'@#-]+)(?: \1\b)+/g, '$1').trim();
}

/** "#4", "4", "number four" or "four" become "4"; anything else (a title) is left as said. */
function taskRef(ref: string): string | undefined {
  const r = ref.replace(/^(?:number|no|#)\s*/, '').trim();
  if (/^(?:this|that|it|the current one|this one|that one)$/.test(r)) return undefined;
  return NUMBERS[r] ?? r;
}

/** The owner's own words for free text (a message, a title): the same words found in the request as said, casing kept. */
function said(request: string, extracted: string): string {
  const words = extracted.split(' ').filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/'/g, `['\u2018\u2019]`));
  const m = words.length ? request.match(new RegExp(words.join(`[\\s,.;:!?"'\u2018\u2019-]+`) + `[.!?]*`, 'i')) : null;
  return (m ? m[0] : extracted).replace(/[\s,;]+$/, '').trim();
}

const name = (s: string | undefined) => (s && !NOT_A_NAME.has(s) ? s.replace(/^@/, '') : null);
const team = (s: string | undefined) => (s && !/^(?:this|that|the current|current|my)$/.test(s) ? s : undefined);
const act = (action: string, args: Record<string, unknown> = {}): Tier0Parse => ({ kind: 'action', action, args: Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined && v !== '')) });

/**
 * The whole request first; then, when it is several sentences ("Hey there, let's try again. Open a canvas for me"),
 * each sentence on its own from the last, which is where a spoken command usually is. Only an action counts there:
 * a yes or no must be the whole answer.
 */
export function parseTier0(request: string, opts: { pending: boolean }): Tier0Parse | null {
  const whole = parseOne(request, opts);
  if (whole) return whole;
  const parts = request.split(/[.!?]+/).map((p) => p.trim()).filter(Boolean);
  for (let i = parts.length - 1; parts.length > 1 && i >= 0; i -= 1) {
    const p = parseOne(parts[i]!, opts);
    if (p?.kind === 'action') return p;
  }
  return null;
}

function parseOne(request: string, opts: { pending: boolean }): Tier0Parse | null {
  const words = (x: string) => said(request, x);
  const raw = request.toLowerCase().replace(/[.!?,]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (opts.pending && YES.test(raw)) return { kind: 'confirm' };
  if (opts.pending && NO.test(raw)) return { kind: 'decline' };
  const s = normalize(request);
  if (!s) return null;
  if (opts.pending && YES.test(s)) return { kind: 'confirm' };
  if (opts.pending && NO.test(s)) return { kind: 'decline' };
  let m: RegExpMatchArray | null;

  // ---------------------------------------------------------- changes (each becomes a pending confirmation)
  if ((m = s.match(/^(?:tell|ask|message|have|get) (?:the )?(.+?) team (?:to |that )?(.+)$/))) return act('message_team', { team: team(m[1]), text: words(m[2]!) });
  if ((m = s.match(/^(?:tell|ask|message|have|get) (?:the )?(@?[\w.-]+) (?:to |that )?(.+)$/)) && name(m[1])) return act('message_agent', { agent: name(m[1]), text: words(m[2]!) });
  if ((m = s.match(/^(?:send|post) (?:a message )?(?:to )?(?:the )?(.+?) team(?: saying| that)? (.+)$/))) return act('message_team', { team: team(m[1]), text: words(m[2]!) });
  if ((m = s.match(/^(?:create|make|set up|start|add)(?: me)?(?: a| an)?(?: new)?(?: (empty|blank|build|research|coordinate|monitor|team))? workspace(?: (?:called|named|for) (.+))?$/))) return act('create_workspace', { template: m[1], name: m[2] ? words(m[2]) : undefined });
  if ((m = s.match(/^(?:add|create|make)(?: a)?(?: new)? task (?:to|for|in|on) (?:the )?(.+?)(?: team)?(?: to| called| named| saying| that says|:) (.+)$/))) return act('create_task', { team: team(m[1]), title: words(m[2]!) });
  if ((m = s.match(/^(?:add|create|make)(?: a)?(?: new)? task(?: called| named| saying| that says|:| to)? (.+)$/))) return act('create_task', { title: words(m[1]!) });
  if ((m = s.match(/^(?:assign|give|hand)(?: over)? (?:the )?task (.+?) to (@?[\w.-]+)$/))) return act('assign_task', { task: taskRef(m[1]!), teammate: m[2] });
  if ((m = s.match(/^(?:assign|give|hand)(?: over)? (?:this|that) (?:task )?to (@?[\w.-]+)$/))) return act('assign_task', { teammate: m[1] });
  if ((m = s.match(/^(start|pause|resume|unpause|cancel) (?:the )?task (.+)$/)) || (m = s.match(/^(start|pause|resume|unpause|cancel) (?:the )?(.+?) task$/))) {
    const verb = { start: 'start_task', pause: 'pause_task', resume: 'resume_task', unpause: 'resume_task', cancel: 'cancel_task' }[m[1] as 'start'];
    return act(verb, { task: taskRef(m[2]!) });
  }
  if ((m = s.match(/^(pause|resume|unpause|stop|end|start|kick off) (?:the |a )?(?:team )?run(?: (?:for|on|of|in) (?:the )?(.+?)(?: team)?)?$/)) || (m = s.match(/^(pause|resume|unpause|stop|end|start|kick off) (?:the )?(.+?)(?:'s|s')? (?:team )?run$/))) {
    const verb = { pause: 'pause_team_run', resume: 'resume_team_run', unpause: 'resume_team_run', stop: 'stop_team_run', end: 'stop_team_run', start: 'start_team_run', 'kick off': 'start_team_run' }[m[1] as 'pause'];
    return act(verb, { team: team(m[2]) });
  }
  if ((m = s.match(/^(?:stop|interrupt|halt) (@?[\w.-]+)(?:'s turn| working)?$/)) && name(m[1])) return act('stop_agent', { agent: name(m[1]) });

  // ---------------------------------------------------------- reads
  if (/\b(?:notifications?|alerts?|the bell)\b/.test(s) || /\b(?:needs?|waiting (?:for|on)|wants?) (?:me|my attention|attention|my input|my approval)\b/.test(s) || /^(?:what|anything) (?:do i need to|should i) (?:look at|do|check)/.test(s)) return act('get_needs_you');
  if (/\b(?:how long|how much time|time left|minutes left|call (?:time|length|usage))\b/.test(s) && /\b(?:call|left|minutes|talking|been)\b/.test(s)) return act('get_call_usage');
  if (/^(?:list|show me|show|what are|which are|read me|tell me|what)(?: all)?(?: of)?(?: my| the)? (?:conversations|chats|sessions)(?: (?:do i have|are there|are open|have i got))?$/.test(s)) return act('list_conversations');
  if (/^(?:list|show me|show|who are|what are|which are|tell me)(?: all)?(?: of)?(?: my| the)? agents$/.test(s) || /^(?:which|what|who|how many) agents (?:are |is )?(?:working|running|busy|active|there)/.test(s)) return act('list_agents');
  if ((m = s.match(/^(?:list|show me|show|what are|read me|read|give me|tell me)(?: all)?(?: of)?(?: my| the)?(?: (active|open|blocked|in progress|in-progress|running|todo|to do|ready|review|in review|paused|done|finished|completed|proposed|cancelled|canceled))? tasks(?: (?:in|for|on) (?:the )?(.+?)(?: team)?)?$/))) return act('list_tasks', { status: m[1] ? STATUS_WORDS[m[1]] : undefined, team: team(m[2]) });
  if ((m = s.match(/^(?:what(?:'s| is) (?:the )?status of|tell me about|how(?:'s| is)|what about|status of|where are we (?:on|with)|what(?:'s| is) happening with) (?:the )?task (.+?)(?: doing| going)?$/))) return act('get_task', { task: taskRef(m[1]!) });
  if ((m = s.match(/^(?:how(?:'s| is)|what(?:'s| is) up with|tell me about|status of|what(?:'s| is) the status of|what(?:'s| is) happening (?:in|with)|check on) (?:the )?(.+?) team(?: doing| going)?$/))) return act('get_team', { team: team(m[1]) });
  if ((m = s.match(/^(?:what(?:'s| has)? happened|what(?:'s| is) new|recent activity|any updates?|what changed|what's changed)(?: recently| lately| today)?(?: (?:in|on|with|for) (?:the )?(.+?)(?: team)?)?$/))) return act('get_recent_activity', { team: team(m[1]) });
  if ((m = s.match(/^(?:what(?:'s| is| has)) (@?[\w.-]+) (?:doing|working on|up to|been doing|been up to)$/)) || (m = s.match(/^(?:how(?:'s| is)) (@?[\w.-]+) (?:doing|getting on|coming along)$/)) || (m = s.match(/^(?:status of|check on) (@?[\w.-]+)$/))) {
    if (name(m[1])) return act('get_agent', { agent: name(m[1]) });
  }
  if (/^(?:give me )?(?:an |the |a )?(?:overview|status update|status report|rundown|summary|update)(?: of everything| on everything)?$/.test(s) || /^(?:what(?:'s| is) (?:going on|happening)|how(?:'s| is| are) (?:everything|things)(?: going)?|where are we(?: at)?|what(?:'s| is) the status)$/.test(s)) return act('get_overview');

  // ---------------------------------------------------------- navigation (the page acts, then acknowledges)
  if ((m = s.match(NAV))) {
    const rest = m[1]!.replace(/\s+(?:up)$/, '');
    let n: RegExpMatchArray | null;
    if ((n = rest.match(/^(.+?) workspace$/)) || (n = rest.match(/^workspace (?:called |named )?(.+)$/))) {
      return /^(?:a|any|some|another|new|other|different)$/.test(n[1]!) ? null : act('switch_workspace', { workspace: n[1] });
    }
    // by its place in the Conversations list: "the first conversation", "conversation 2"
    if ((n = rest.match(/^(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|\d+(?:st|nd|rd|th)?) (?:conversation|chat|session)$/)) || (n = rest.match(/^(?:conversation|chat|session) (?:number |#)?(\d+|one|two|three|four|five|six|seven|eight|nine|ten)$/))) return act('open_conversation', { position: n[1] });
    if ((n = rest.match(/^(.+?)(?:'s|s') (?:conversation|chat|session)$/)) || (n = rest.match(/^(?:conversation|chat|session) with (.+)$/))) return name(n[1]) ? act('open_conversation', { agent: name(n[1]) }) : act('open_conversation');
    if ((n = rest.match(/^task (.+)$/)) || (n = rest.match(/^(this|that) task$/))) return act('open_task', { task: taskRef(n[1]!) });
    if ((n = rest.match(/^(?:this|that) team(?:'s)? (board|tasks|activity)$/))) return act('open_team', { view: n[1] === 'activity' ? 'activity' : 'tasks' });
    if ((n = rest.match(/^(.+?)(?:'s)? (board|team|tasks board)$/)) || (n = rest.match(/^team (.+)$/))) return act('open_team', { team: team(n[1]), view: n[2] && n[2] !== 'team' ? 'tasks' : undefined });
    if ((n = rest.match(/^(.+?) project$/)) || (n = rest.match(/^project (.+)$/))) return /^(?:a|any|this|that)$/.test(n[1]!) ? null : act('open_project', { project: n[1] });
    const panel = PANEL_WORDS[rest.replace(/\s+(?:panel|tool|view|page|tab|window)$/, '')];
    if (panel) return act('open_panel', { panel });
  }
  return null;
}
