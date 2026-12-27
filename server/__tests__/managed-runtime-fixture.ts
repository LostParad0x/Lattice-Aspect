import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { CLAUDE_HELP } from './fixtures/cli-help.js';
import { CODEX_CONTRACT } from '../agents/managed/codex-contract.js';
import { CODEX_CONFINED_OFF } from '../agents/managed/codex-features.js';
import { TRIAL_ENABLED_FEATURES } from '../agents/managed/codex-trial.js';

/**
 * A schema bundle shaped like Codex's own (`codex app-server generate-json-schema`: ClientRequest, ServerNotification and
 * ServerRequest unions, the types under definitions.v2), built from the adapter's contract so a stand-in Codex offers exactly
 * what the adapter uses. drop takes away whole messages ('turn/completed'), paths ('thread/start response.approvalsReviewer')
 * or values ('thread/start params.sandbox=danger-full-access'), as a Codex lacking them would.
 */
export function codexContractSchema(drop: { messages?: string[]; paths?: string[]; values?: string[] } = {}): unknown {
  const v2: Record<string, any> = {}, unions: Record<string, any[]> = { ClientRequest: [], ServerNotification: [], ServerRequest: [] };
  const shape = (key: string, entries: readonly string[] = []) => {
    const root: any = { type: 'object', properties: {} };
    for (const entry of entries) {
      const [where, wanted] = entry.split('='), parts = where!.split('.');
      if (drop.paths?.includes(`${key}.${where}`)) continue;
      let node = root;
      parts.forEach((part, i) => {
        node.properties ??= {};
        node = node.properties[part] ??= {};
        if (i === parts.length - 1 && wanted) node.enum = [...new Set([...(node.enum ?? []), ...wanted.split('|').filter(v => !drop.values?.includes(`${key}.${where}=${v}`))])];
      });
    }
    return root;
  };
  let n = 0;
  const add = (union: string, method: string, params?: readonly string[], response?: readonly string[], responseType?: string) => {
    if (drop.messages?.includes(method)) return;
    const name = `M${n++}`, hasParams = !!params && !responseType;
    if (hasParams) v2[`${name}Params`] = shape(`${method} params`, params);
    if (response) { const type = responseType ? responseType.replace(/^v2\//, '') : `${name}Response`; v2[type] = shape(`${method} response`, response); }
    unions[union]!.push({ type: 'object', properties: { method: { enum: [method], type: 'string' }, ...(hasParams ? { params: { $ref: `#/definitions/v2/${name}Params` } } : {}) } });
  };
  for (const [method, entry] of Object.entries(CODEX_CONTRACT.requests)) add('ClientRequest', method, entry.params ?? [], entry.response, entry.responseType);
  for (const [method, paths] of Object.entries(CODEX_CONTRACT.notifications)) add('ServerNotification', method, paths);
  for (const [method, entry] of Object.entries(CODEX_CONTRACT.serverRequests)) add('ServerRequest', method, entry.params ?? [], entry.response ?? []);
  return { $schema: 'http://json-schema.org/draft-07/schema#', title: 'CodexAppServerProtocol', definitions: { ...Object.fromEntries(Object.entries(unions).map(([k, list]) => [k, { oneOf: list }])), v2 } };
}
/** The stand-in's schema per mode: a Codex that lacks one thing the adapter uses. */
const SCHEMA_DROPS: Record<string, Parameters<typeof codexContractSchema>[0]> = {
  'schema-no-attachment': { paths: ['thread/fork params.attachToSource'] },
  'schema-no-reviewer': { paths: ['thread/start response.approvalsReviewer'] },
  'schema-no-full-access': { values: ['thread/start params.sandbox=danger-full-access', 'thread/resume params.sandbox=danger-full-access'] },
  'schema-no-turn-completed': { messages: ['turn/completed'] },
  'schema-no-ratelimits': { messages: ['account/rateLimits/read'] },
};

/** Synthetic JSONL peers shaped like Codex's generated types (0.160.0 and 0.167.0 agree on every part the adapter uses), with
 * the schema codexContractSchema builds for `app-server generate-json-schema`, and SDK 0.3.285 control types.
 * The Claude tests run the REAL SDK transport against this child, not a replacement query() implementation. */
export function runtimeFixture(root: string, provider: 'claude' | 'codex', mode = 'normal'): string {
  const req = createRequire(import.meta.url);
  const file = path.join(root, `${provider}.cjs`);
  // schema-deep: nested deeper than the check can walk (it throws, and its answer must not be kept)
  if (provider === 'codex') fs.writeFileSync(path.join(root, 'codex-schema.json'), mode === 'schema-deep' ? `{"definitions":{"ClientRequest":${'{"oneOf":['.repeat(20000)}{}${']}'.repeat(20000)}}}` : JSON.stringify(codexContractSchema(SCHEMA_DROPS[mode])));
  fs.writeFileSync(file, String.raw`
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { createInterface } = require('readline');
const provider = ${JSON.stringify(provider)};
const mode = ${JSON.stringify(mode)};
if(provider==='claude'&&process.argv.includes('--help')){process.stdout.write(${JSON.stringify(CLAUDE_HELP)}.split('\n').filter(l=>!(mode==='claude-no-restricted'&&/^\s+--restricted\b/.test(l))).join('\n')+'\n');process.exit(0);}
if(provider==='claude'&&mode==='claude-newer'&&process.argv.includes('--version')){console.log('2.1.322 (Claude Code)');process.exit(0);}
// Codex's own feature list as a confined launch leaves it: the off-list off (its older name collab listed too, as these tests
// always had it), the confined launch's own features on
const FEATURES_OFF = ${JSON.stringify([...new Set(['multi_agent', 'collab', 'apps', 'plugins', 'browser_use', 'computer_use', 'js_repl', 'image_generation', ...CODEX_CONFINED_OFF.filter(n => n !== 'codex_hooks')])])};
const FEATURES_ON = ${JSON.stringify([...TRIAL_ENABLED_FEATURES])};
if(process.argv.includes('--version')){if(mode==='preflight-swap')fs.appendFileSync(__filename,'\n// synthetic change after version check\n');console.log(mode==='wrong-version'?'9.9.9':provider==='codex'?'codex-cli 0.160.0':'2.1.285 (Claude Code)');process.exit(0);}
if(process.argv.includes('agents')){console.log('[]');process.exit(0);}
// Codex's own schema (codex-contract.ts): written where --out says; each call noted apart from calls.jsonl
if(process.argv.includes('generate-json-schema')){const out=process.argv[process.argv.indexOf('--out')+1];fs.appendFileSync(path.join(__dirname,'schema-calls.jsonl'),JSON.stringify({args:process.argv.slice(2)})+'\n');if(mode==='schema-fails'){process.stderr.write('error: unrecognized subcommand');process.exit(2);}fs.mkdirSync(out,{recursive:true});fs.copyFileSync(path.join(__dirname,'codex-schema.json'),path.join(out,'codex_app_server_protocol.schemas.json'));process.exit(0);}
const clientUrl = ${JSON.stringify(pathToFileURL(req.resolve('@modelcontextprotocol/sdk/client/index.js')).href)};
const transportUrl = ${JSON.stringify(pathToFileURL(req.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href)};
const root = process.env.AOS_FIXTURE_ROOT;
const record = (value) => fs.appendFileSync(path.join(root, 'calls.jsonl'), JSON.stringify(value) + '\n');
record({fixture:'argv',args:process.argv.slice(2)});
if(process.argv.includes('debug')&&process.argv.includes('models')){process.stdout.write(JSON.stringify({models:[{slug:'fixture-model',multi_agent_version:'v2'}]}));process.exit(0);}
let mcpStatusCalls=0;
record({fixture:'environment',injectionPresent:['NODE_OPTIONS','OPENAI_BASE_URL','HTTPS_PROXY','ANTHROPIC_BASE_URL','ANTHROPIC_AUTH_TOKEN','OPENAI_API_KEY'].filter(k=>!!process.env[k])});
process.on('uncaughtException',(error)=>{record({fixture:'error',error:error.stack});process.exit(1);});
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const sessionAt = process.argv.indexOf('--session-id');
const sessionArg = process.argv.find(a => a.startsWith('--session-id='));
let native = sessionArg ? sessionArg.slice('--session-id='.length) : sessionAt >= 0 ? process.argv[sessionAt + 1] : randomUUID();
let turn = randomUUID();
let user;
let hooks;
let contextServer;
let threadMcp, standardWriteConfig;
const probes = new Map();
// reach-mcp (mcp-reach, 2026-11-13): the owner's Codex servers as Codex 0.167.0 treats them, measured on his PC: every
// enabled server is started afresh for each listing of their state, and fusion_360 (an http server whose program is closed)
// takes the milliseconds in mcp-wait-ms beside calls.jsonl (1500 if none) to fail each time (9.5 s on his PC: an OAuth look and three initialize attempts, about 2 s
// a refused connection on Windows). Off at launch (-c mcp_servers.<name>.enabled=false) it is listed, not started; for the
// thread, also off when the thread's own overrides switch it off. The thread's own start reports each server and warns.
const REACH_SERVERS = ['blender','fusion_360','maya'];
const reachWait = () => { try { return Number(fs.readFileSync(path.join(root, 'mcp-wait-ms'), 'utf8')) || 1500; } catch { return 1500; } };
const launchOff = (name) => process.argv.includes('mcp_servers.'+name+'.enabled=false');
const reachOn = (name, scoped) => !launchOff(name) && (!scoped || threadMcp?.[name]?.enabled !== false);
const REACH_ERROR = 'MCP startup failed: handshaking with MCP server failed: Send message error Transport [codex_rmcp_client::tool_list_changes::ToolListChanges<codex_rmcp_client::event_notification_transport::EventNotificationTransport<rmcp::transport::worker::WorkerTransport<StreamableHttpClientWorker>>>] error: Client error: HTTP request failed: http/request failed: error sending request for url (http://127.0.0.1:27182/mcp?token=fixture-secret-value), when send initialize request';
// slow-cmd-mcp (mcp-reach follow-up, 2026-11-14): a local command server (slow_cmd) that takes the same wait to start, as
// his Python servers take seconds to import: each listing of every server starts it afresh and waits for it, as Codex does;
// the thread's own start has it ready that long after the thread started; asked alone of the thread (serverName with
// threadId), it is answered from the thread's own connection, once that has it. slow-cmd-mcp-old: a Codex that refuses
// serverName (an older one), so the adapter falls back to the full listing.
const SLOW_SERVERS = ['blender','maya','slow_cmd'];
let threadStartedAt = 0;
const slowEntry = (name, scoped) => ({name,runtimeStatus:scoped?(reachOn(name,true)?'connected':'disabled'):null,tools:{},toolsError:null,resources:[],resourceTemplates:[],authStatus:'unsupported'});
const slowStartup = () => {
 threadStartedAt = Date.now();
 const on = SLOW_SERVERS.filter(n => reachOn(n, true));
 for (const name of on) note('mcpServer/startupStatus/updated',{threadId:native,name,status:'starting',error:null,failureReason:null});
 for (const name of on.filter(n => n !== 'slow_cmd')) note('mcpServer/startupStatus/updated',{threadId:native,name,status:'ready',error:null,failureReason:null});
 if (on.includes('slow_cmd')) setTimeout(() => note('mcpServer/startupStatus/updated',{threadId:native,name:'slow_cmd',status:'ready',error:null,failureReason:null}), reachWait());
};
const reachStartup = () => {
 note('warning',{threadId:native,message:'MCP startup incomplete for http://127.0.0.1:27182/mcp/s/abcdef1234567890abcdef/x?key=fixture-secret-value'});
 const on = REACH_SERVERS.filter(n => reachOn(n, true));
 for (const name of on) note('mcpServer/startupStatus/updated',{threadId:native,name,status:'starting',error:null,failureReason:null});
 for (const name of on.filter(n => n !== 'fusion_360')) note('mcpServer/startupStatus/updated',{threadId:native,name,status:'ready',error:null,failureReason:null});
 if (on.includes('fusion_360')) setTimeout(() => note('mcpServer/startupStatus/updated',{threadId:native,name:'fusion_360',status:'failed',error:REACH_ERROR,failureReason:null}), reachWait());
};
const probe = (id, request) => new Promise(resolve => { probes.set(id, resolve); send({type:'control_request',request_id:id,request}); });
const mcpRead = async () => {
 if(!contextServer||mode.startsWith('slow-cmd-mcp'))return;
 const {Client} = await import(clientUrl), {StdioClientTransport} = await import(transportUrl);
 const client = new Client({name:'fixture-runtime',version:'1.0.0'});
 const transport = new StdioClientTransport({...contextServer,env:{PATH:process.env.PATH,...contextServer.env},stderr:'pipe'});
 transport.stderr?.on('data',(chunk)=>record({fixture:'bridge-stderr',text:String(chunk)}));
 await client.connect(transport);
 const listed=await client.listTools();record({fixture:'mcp-tools',names:listed.tools.map(t=>t.name)});
 const result=await client.callTool({name:'read_context',arguments:{}});record({fixture:'mcp-context',result});
 try{const denied=await client.callTool({name:'write_vault',arguments:{text:'forbidden'}});record({fixture:'mcp-deny',refused:denied.isError===true,result:denied});}catch{record({fixture:'mcp-deny',refused:true});}
 await client.close();
 if(provider==='codex')note('item/completed',{threadId:native,turnId:turn,item:{id:'context-read',type:'mcpToolCall',server:'agentic_context',tool:'read_context',status:'completed',result}});
 else msg({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:'context-read',content:'Read selected context'}]},parent_tool_use_id:null});
};
const rpc = (id, result) => send({id,result});
const note = (method, params) => send({method,params});
const control = (id, response) => send({type:'control_response',response:{subtype:'success',request_id:id,response}});
const msg = (obj) => send({uuid:randomUUID(),session_id:native,...obj});
// A background task that ended after the last turn (real-turn proof, 2026-11-20): its notification, then the result of its own
// turn, which names another message. task-notification-first: the notification before the init message and its result after it,
// as measured; task-notification-late: both after this turn's reply began, with no result of this message's after them
const noticed = () => msg({type:'system',subtype:'task_notification',task_id:'bq072xpye',status:'stopped',output_file:'out',summary:'Background shell stopped'});
const noticeResult = () => {msg({type:'result',subtype:'success',terminal_reason:'completed',user_message_uuid:'task-notification-turn',user_message_uuids:['task-notification-turn'],origin:{kind:'task-notification'},is_error:false,result:'',num_turns:0,duration_ms:1,duration_api_ms:0,total_cost_usd:0,usage:{input_tokens:0,output_tokens:0},modelUsage:{},permission_denials:[],stop_reason:null});};
const finish = () => {
 if(provider === 'codex') note('turn/completed',{threadId:native,turn:{id:turn,status:'completed',items:[],error:null}});
 else {if(mode==='task-notification-late'){noticed();noticeResult();return;}
 msg({type:'assistant',parent_tool_use_id:null,user_message_uuid:user,message:{id:randomUUID(),type:'message',role:'assistant',model:'fixture-model',content:[{type:'text',text:'Fixture reply: selected context and requested actions were inspected.'}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:8,output_tokens:4}}});msg({type:'result',subtype:mode==='result-error'?'error_during_execution':'success',...(mode==='result-error'?{errors:['synthetic execution error']}:{}),terminal_reason:mode==='result-interrupted'?'aborted_tools':'completed',user_message_uuid:mode==='result-unrelated'?'different-action':user,is_error:mode==='result-error',result:'Fixture reply',num_turns:1,duration_ms:1,duration_api_ms:1,total_cost_usd:0,usage:{input_tokens:8,output_tokens:4},modelUsage:{},permission_denials:[],stop_reason:'end_turn'});}
};
const ask = () => {
 if(provider === 'codex') send({id:'q1',method:'item/tool/requestUserInput',params:{threadId:native,turnId:turn,itemId:'question',questions:[{id:'q',header:'Choice',question:mode==='secret-question'?'SYNTHETIC_SECRET_QUESTION':'Which value?',isSecret:mode==='secret-question',options:[{label:'one',description:'First'}]}]}});
 else send({type:'control_request',request_id:'q1',request:{subtype:'can_use_tool',tool_name:'AskUserQuestion',input:{questions:[{question:'Which value?',header:'Choice',options:[{label:'one',description:'First'}],multiSelect:false}]},tool_use_id:'question'}});
};
createInterface({input:process.stdin}).on('line',async (line) => {
 const m=JSON.parse(line); record(m);
 if(provider === 'codex') {
  if(m.method === 'initialize' && (mode === 'exit-in-discovery' || mode === 'exit-with-launch-mode' && process.argv.includes('windows.sandbox="mxc"'))) { process.stderr.write(process.argv.includes('windows.sandbox="mxc"') ? 'fixture configured AppContainer\n' : 'fixture without AppContainer\n', () => process.exit(42)); return; }
  if(m.method === 'initialize') rpc(m.id,{userAgent:mode==='wrong-version'?'fixture/9.9.9':mode==='newer-codex'?'fixture/0.199.0 (Windows 11; x64)':mode==='no-version'?'fixture':'fixture/0.160.0',platformFamily:'windows',platformOs:'windows'});
  else if(m.method === 'account/read') rpc(m.id,{account:mode==='no-account'?null:{type:mode==='api-account'?'apiKey':'chatgpt',email:null,planType:'pro'},requiresOpenaiAuth:mode!=='no-auth-required'});
  else if(m.method === 'experimentalFeature/list') rpc(m.id,{data:[...new Set([...FEATURES_OFF.filter(name=>mode!=='unlisted-'+name),...FEATURES_ON,...(mode==='unknown-feature'?['future_execution']:[]),...(mode==='newer-codex'?['future_helper','cli_daybreak']:[]),...(mode.startsWith('elicit')?['tool_call_mcp_elicitation']:[])])].map(name=>({name,enabled:FEATURES_ON.includes(name)||mode==='plugin-mcp'&&name==='plugins'||mode==='enabled-feature'&&name==='computer_use'||mode==='enabled-'+name||mode==='unknown-feature'&&name==='future_execution'||mode==='newer-codex'&&['future_helper','cli_daybreak'].includes(name)||mode.startsWith('elicit')&&['plugins','browser_use','tool_call_mcp_elicitation'].includes(name)})),nextCursor:null});
  else if(m.method === 'app/installed') rpc(m.id,{apps:mode==='callable-app'?[{id:'fixture-app',callable:true}]:[]});
  else if(m.method === 'config/read' && standardWriteConfig) {
    const config = structuredClone(standardWriteConfig);
    const permissions = config.permissions['agentic-os-standard-write'].filesystem;
    if(mode==='standard-write-missing') delete permissions[path.join(process.cwd(),'indexes')];
    if(mode==='standard-write-writable') permissions[path.join(process.cwd(),'data')]='write';
    rpc(m.id,{config});
  }
  else if(m.method === 'config/read' && (mode==='plugin-mcp' || mode==='exit-with-launch-mode')) rpc(m.id,{config:{mcp_servers:{}}});
  else if(m.method === 'config/read' && mode.startsWith('slow-cmd-mcp')) rpc(m.id,{config:{mcp_servers:Object.fromEntries(SLOW_SERVERS.map(n=>[n,{}]))}});
  else if(m.method === 'config/read' && mode.startsWith('elicit')) rpc(m.id,{config:{mcp_servers:mode==='elicit-norepl'?{}:{node_repl:{}}}});
  else if(m.method === 'hooks/list') rpc(m.id,{data:[{cwd:process.cwd(),hooks:mode==='enabled-hook'?[{enabled:true}]:[],warnings:mode==='missing-hook-warnings'?undefined:mode==='hook-warning'?['fixture warning']:[],errors:mode==='missing-hook-errors'?undefined:[]}]});
  else if(m.method === 'plugin/installed' && mode==='slow-cmd-mcp-plugin') rpc(m.id,{marketplaces:[{name:'openai-curated',plugins:[{id:'github@openai-curated',name:'github',installed:true,enabled:true}]}],marketplaceLoadErrors:[]});
  else if(m.method === 'plugin/installed') rpc(m.id,{marketplaces:mode.startsWith('elicit')?(process.argv.includes('features.plugins=false')?[]:[{name:'openai-bundled',plugins:mode==='elicit-noplugin'?[]:[{id:'browser@openai-bundled',name:'browser',installed:true,enabled:true},{id:'chrome@openai-bundled',name:'chrome',installed:true,enabled:true},...(mode==='elicit-others'?[{id:'github@openai-curated',name:'github',installed:true,enabled:!process.argv.includes('plugins.github@openai-curated.enabled=false')}]:[])]}]):['enabled-plugin','missing-plugin-installed','missing-plugin-enabled'].includes(mode)?[{plugins:[{installed:mode==='missing-plugin-installed'?undefined:true,enabled:mode==='missing-plugin-enabled'?undefined:mode==='enabled-plugin'}]}]:[],marketplaceLoadErrors:[]});
  else if(m.method === 'skills/list') {
   // The plugins Codex syncs for the account: on 200 ms after start, only with the plugins feature on, and reached only by name.
   // elicit-newremote: one more appears once a turn has started, so discovery has not seen it the first time.
   const started=globalThis.fixtureStart??=Date.now(), off=process.argv.find(a=>a.startsWith('skills.config='))??'', marker=path.join(root,'new-remote-plugin');
   if(mode==='elicit-newremote'&&process.argv.includes('features.browser_use=true')) fs.writeFileSync(marker,'');
   const late=mode==='elicit-remote'||mode==='elicit-newremote'?['google-drive:google-docs',...(mode==='elicit-newremote'&&fs.existsSync(marker)?['work-pets:create-pet']:[])]:[];
   const landed=process.argv.includes('features.plugins=true')&&Date.now()-started>=200;
   rpc(m.id,{data:[{cwd:process.cwd(),skills:mode==='enabled-skill'?[{enabled:true}]:landed?late.map(name=>({name,enabled:!off.includes(JSON.stringify(name))})):[],errors:mode==='missing-skill-errors'?undefined:[]}]});
  }
  else if(m.method === 'thread/turns/list') {if(mode==='adaptive-history'||mode==='oversized-item'){const count=m.params.limit;rpc(m.id,{data:Array.from({length:count},(_,i)=>({id:'saved-turn-'+i,status:'completed',padding:'字'.repeat(mode==='oversized-item'?400000:250000),items:[{type:'userMessage',clientId:process.env.AOS_EXPECT_ACTION}]})),nextCursor:null});return;}const page=Number(m.params.cursor||0);rpc(m.id,{data:mode==='big-history'?Array.from({length:10},(_,i)=>({id:page===8&&i===9?'saved-turn':'turn-'+page+'-'+i,status:'completed',items:page===8&&i===9?[{id:'NOT-THE-CLIENT-ID',type:'userMessage',clientId:process.env.AOS_EXPECT_ACTION}]:[],itemsView:'summary'})):mode==='recovery'?[{id:'saved-turn',status:'completed',items:[],itemsView:'summary'}]:[],nextCursor:mode==='big-history'&&page<8?String(page+1):null});}
  else if(m.method === 'thread/items/list') rpc(m.id,{data:[],nextCursor:null});
  else if(m.method === 'account/rateLimits/read') rpc(m.id,{ordinaryUsageAllowed:true,accountId:'fixture-account-id',rateLimits:{limitId:'codex',limitName:null,normalModelSlug:null,primary:{usedPercent:12,windowDurationMins:300,resetsAt:1762400000},secondary:{usedPercent:35,windowDurationMins:10080,resetsAt:1762900000},credits:{hasCredits:false},individualLimit:null,spendControlReached:null,planType:'pro',rateLimitReachedType:null},rateLimitsByLimitId:null,rateLimitResetCredits:null,rateLimitUpsell:{banner:'fixture'}});
  else if(m.method === 'model/list') rpc(m.id,{data:[{id:m.params.cursor?'fixture-model':'other-model',model:m.params.cursor?'fixture-model':'other-model',supportedReasoningEfforts:[{reasoningEffort:'high',description:'High'}],inputModalities:['text','image']}],nextCursor:m.params.cursor?null:'fixture-page'});
  else if(m.method === 'thread/start' && mode==='plugin-mcp' && !m.params.config?.mcp_servers?.codex_app?.command) send({id:m.id,error:{code:-32600,message:'failed to load configuration: invalid transport in mcp_servers.codex_app'}});
  else if(m.method === 'mcpServerStatus/list' && mode.startsWith('slow-cmd-mcp')) {
   const scoped=!!m.params.threadId, one=m.params.serverName;
   const ctx=scoped&&contextServer?[{name:'agentic_context',runtimeStatus:'connected',tools:{read_context:{name:'read_context'},search_context:{name:'search_context'}},toolsError:null,resources:[],resourceTemplates:[],authStatus:'unsupported'}]:[];
   if(one!==undefined&&mode==='slow-cmd-mcp-old'){send({id:m.id,error:{code:-32602,message:'Invalid request: unknown field serverName'}});return;}
   if(one!==undefined&&scoped){const left=one==='slow_cmd'&&reachOn('slow_cmd',true)?Math.max(0,threadStartedAt+reachWait()-Date.now()):0;setTimeout(()=>rpc(m.id,{data:[...SLOW_SERVERS.filter(n=>n===one).map(n=>slowEntry(n,true)),...ctx.filter(c=>c.name===one)],nextCursor:null}),left);return;}
   setTimeout(()=>rpc(m.id,{data:[...SLOW_SERVERS.map(n=>slowEntry(n,scoped)),...ctx],nextCursor:null}),reachOn('slow_cmd',scoped)?reachWait():0);
  }
  else if(m.method === 'mcpServerStatus/list' && mode === 'reach-mcp') { const scoped=!!m.params.threadId, slow=reachOn('fusion_360', scoped); setTimeout(() => rpc(m.id,{data:REACH_SERVERS.map(name=>({name,runtimeStatus:scoped?(reachOn(name,true)?(name==='fusion_360'?'failed':'connected'):'disabled'):null,tools:{},toolsError:name==='fusion_360'&&slow?REACH_ERROR:null,resources:[],resourceTemplates:[],authStatus:'unsupported'})),nextCursor:null}), slow ? reachWait() : 0); }
  else if(m.method === 'mcpServerStatus/list') { if(!['full','toolsAndAuthOnly'].includes(m.params.detail))throw Error('invalid installed detail enum'); rpc(m.id,{data:[...(mode==='plugin-mcp'?[{name:'codex_app',runtimeStatus:!m.params.threadId?'connected':'disabled',tools:{}}]:[]),...(mode==='disabled-mcp'?[{name:'foreign',runtimeStatus:m.params.threadId?'disabled':'connected',tools:{arbitrary:{name:'arbitrary'}}}]:[]),...(mode.startsWith('elicit')&&mode!=='elicit-norepl'?[{name:'node_repl',runtimeStatus:!m.params.threadId?'connected':threadMcp?.node_repl?.enabled===true?'connected':'disabled',tools:mode==='elicit-nojs'?{}:{js:{name:'js'},js_reset:{name:'js_reset'},turn_ended:{name:'turn_ended'}}}]:[]),...(mode==='user-mcp'?['blender','maya'].map(name=>({name,runtimeStatus:!m.params.threadId?'connected':threadMcp?.[name]?.enabled===true?'connected':'disabled',tools:{}})):[]),...(contextServer?[{name:'agentic_context',runtimeStatus:'connected',tools:{read_context:{name:'read_context'},search_context:{name:'search_context'}},toolsError:null,resources:[],resourceTemplates:[],authStatus:'unsupported'}]:[])],nextCursor:null}); }
  else if(m.method === 'thread/read') rpc(m.id,{thread:{id:m.params.threadId,status:{type:'notLoaded'},turns:mode==='big-history'&&m.params.includeTurns!==false?[{items:[{type:'commandExecution',aggregatedOutput:'x'.repeat(4200000)},{type:'fileChange',changes:[{diff:'x'.repeat(4200000)}]}]}]:mode==='recovery'?[{id:'saved-turn',status:'completed',items:[]}]:[]}});
  else if(m.method === 'thread/start' && m.params.historyMode) rpc(m.id,{thread:{id:'fixture-fork',historyMode:'paginated',ephemeral:false,turns:[]}});
  // Only the attached fork can become a conversation binding. Simulate a missing or ambiguous response here,
  // after the empty source has been released and before any turn may start.
  else if(mode==='first-use' && m.method==='thread/fork' && m.params.attachToSource && fs.existsSync(path.join(root,'refuse'))) {
   const fault=fs.readFileSync(path.join(root,'refuse'),'utf8');
   record({fixture:'creation-pending'});
   if(fault==='lost')process.exit(0);
   if(fault==='delay'){setTimeout(()=>rpc(m.id,{thread:{id:native}}),300);return;}
   if(fault==='created-error')note('thread/started',{thread:{id:native}});
   send({id:m.id,...(fault==='malformed'?{result:{thread:{id:native}}}:{}),error:{code:-32603,message:'Synthetic explicit creation refusal'}});
  }
  else if(m.method === 'thread/name/set' || m.method === 'thread/unsubscribe') rpc(m.id,{});
  else if(m.method === 'thread/start' || m.method === 'thread/fork' || m.method === 'thread/resume') { standardWriteConfig=m.params.permissions==='agentic-os-standard-write'?m.params.config:undefined; contextServer=m.params.config?.mcp_servers?.agentic_context; threadMcp=m.params.config?.mcp_servers;if(m.method==='thread/resume')native=m.params.threadId;rpc(m.id,{thread:{id:native,status:{type:'idle'},parentThreadId:m.method==='thread/fork'?null:'fixture-parent',historyMode:'paginated',ephemeral:false,attachedToThreadId:m.params.attachToSource?m.params.threadId:null,forkedFromId:'fixture-fork',turns:mode==='big-history'&&m.method==='thread/resume'&&m.params.excludeTurns!==true?[{items:[{type:'commandExecution',aggregatedOutput:'x'.repeat(4200000)},{type:'fileChange',changes:[{diff:'x'.repeat(4200000)}]}]}]:[]},model:m.params.model,modelProvider:mode==='wrong-provider'?'alternate':'openai',activePermissionProfile:m.params.permissions?{id:m.params.permissions,extends:null}:null,sandbox:m.params.sandbox==='danger-full-access'&&mode!=='no-full-access'?{type:'dangerFullAccess'}:{type:m.params.sandbox==='read-only'||m.params.permissions==='agentic-os-standard-read'?'readOnly':'workspaceWrite',networkAccess:m.params.permissions?!!m.params.config?.permissions?.[m.params.permissions]?.network?.enabled:m.params.config?.sandbox_workspace_write?.network_access===true,writableRoots:mode==='echo-roots'?[process.cwd(),...(m.params.config?.sandbox_workspace_write?.writable_roots??[])]:mode==='extra-root'?[process.cwd(),process.env.AOS_FIXTURE_EXTRA_ROOT]:[mode==='widened-policy'?path.dirname(process.cwd()):process.cwd()],excludeTmpdirEnvVar:true,excludeSlashTmp:true},approvalPolicy:mode==='no-full-access'||mode==='never-ignored'?'on-request':(m.params.approvalPolicy??'on-request'),approvalsReviewer:mode==='guardian'?'guardian':'user'}); if(mode==='reach-mcp')reachStartup(); if(mode.startsWith('slow-cmd-mcp'))slowStartup(); }
  else if(m.method === 'turn/start') {
   if(mode==='malformed'){process.stdout.write('invalid-json\n');return;}
   if(mode==='oversized'){process.stdout.write('x'.repeat(4100000));return;}
   if(mode==='lost-before-ack'){process.exit(0);return;}
   user=m.params.clientUserMessageId;if(mode==='early-terminal'){note('turn/completed',{threadId:native,turn:{id:turn,status:'completed'}});rpc(m.id,{turn:{id:turn,status:'inProgress',items:[],error:null}});return;}
   if(mode==='pre-ack-burst'||mode==='pre-ack-overflow')for(let i=0;i<(mode==='pre-ack-overflow'?2001:750);i++)note('item/agentMessage/delta',{threadId:native,turnId:turn,itemId:'early-reply',delta:'CJK 字符 /path/ \\ filename '+i});
   rpc(m.id,{turn:{id:turn,status:'inProgress',items:[],error:null}});
   if(mode==='reroute'){note('model/rerouted',{threadId:native,turnId:turn,fromModel:'fixture-model',toModel:'unauthorized-model'});return;}
   if(mode==='reroute-continue')note('model/rerouted',{threadId:native,turnId:turn,fromModel:'fixture-model',toModel:'other-fixture-model'});
   // a subagent of this turn: announced by thread/started (subagent) or by the parent's collab tool call (subagent-collab)
   if(mode==='subagent'||mode==='subagent-collab'){const sub=mode==='subagent'?'sub-1':'sub-2';if(mode==='subagent')note('thread/started',{thread:{id:sub,parentThreadId:native,agentNickname:'Ada',agentRole:'explorer'}});else note('item/completed',{threadId:native,turnId:turn,item:{id:'collab-1',type:'collabAgentToolCall',tool:'spawnAgent',status:'completed',receiverThreadIds:[sub],agentsStates:{}}});note('item/completed',{threadId:sub,turnId:'sub-turn',item:{id:'cmd-1',type:'commandExecution',command:'npm test',status:'completed',exitCode:0}});note('item/completed',{threadId:sub,turnId:'sub-turn',item:{id:'fc-1',type:'fileChange',status:'completed',changes:[{path:path.join(process.cwd(),'sub-note.md'),kind:{type:'add'},diff:''}]}});send({id:'sub-req',method:'item/commandExecution/requestApproval',params:{threadId:sub,turnId:'sub-turn',itemId:'cmd-2',command:'rm -rf x'}});note('turn/completed',{threadId:sub,turn:{id:'sub-turn',status:'completed',items:[],error:null}});note('item/completed',{threadId:'stranger-thread',turnId:'x',item:{id:'s-1',type:'commandExecution',command:'not mine',status:'completed'}});setTimeout(finish,150);return;}
   if(mode==='secret-question'){ask();return;}
   if(mode==='elicit-legacy'){send({id:'e1',method:'item/tool/requestUserInput',params:{threadId:native,turnId:turn,itemId:'call-1',questions:[{id:'mcp_tool_call_approval_call-1',header:'Approve',question:'Allow the js tool?',isSecret:false,options:[{label:'Allow',description:''},{label:'Allow for this session',description:''},{label:"Allow and don't ask me again",description:''},{label:'Cancel',description:''}]}]}});return;}
   if(mode.startsWith('elicit')){const approval={threadId:native,turnId:null,serverName:'node_repl',mode:'form',_meta:{codex_approval_kind:'mcp_tool_call',persist:['session','always'],tool_title:'js',tool_params:{code:'await sky.list_windows()'}},message:'Allow the js tool?',requestedSchema:{type:'object',properties:{}}};const shape={'elicit-stranger':{serverName:'stranger'},'elicit-thread':{threadId:'another-thread'},'elicit-turn':{turnId:'old-turn'},'elicit-verify':{mode:'openai/userVerification',title:'t',description:'d',challenge:'c'},'elicit-secret':{requestedSchema:{type:'object',properties:{password:{type:'string'}}}},'elicit-form':{message:'Which?',_meta:null,requestedSchema:{type:'object',properties:{level:{type:'string',enum:['a','b']},note:{type:'string'}},required:['level']}},'elicit-url':{mode:'url',_meta:null,message:'Sign in',url:'https://example.com/auth',elicitationId:'e-1'},'elicit-turn-null-ok':{},'elicit-confirm':{_meta:null,message:'Delete these records?'}}[mode]||{};send({id:'e1',method:'mcpServer/elicitation/request',params:{...approval,...shape}});if(mode==='elicit-resolved'){note('serverRequest/resolved',{threadId:native,requestId:'e1'});setTimeout(finish,100);}if(mode==='elicit-disconnect')setTimeout(()=>process.exit(0),150);return;}
   if(mode==='late-turn'){note('turn/completed',{threadId:native,turn:{id:'old-turn',status:'completed'}});send({id:'wrong-turn-request',method:'item/tool/requestUserInput',params:{threadId:native,turnId:'old-turn',itemId:'old-question',questions:[]}});}
   if(mode==='lost-after-ack'){process.exit(0);return;}
   if(mode==='file-change'){const change={path:path.join(process.cwd(),'changed.txt'),kind:{type:'update',move_path:null},diff:'@@ -1 +1 @@'};note('item/started',{threadId:native,turnId:turn,item:{id:'patch-1',type:'fileChange',status:'inProgress',changes:[change]}});note('item/completed',{threadId:native,turnId:turn,item:{id:'patch-1',type:'fileChange',status:'completed',changes:[change]}});}
   if(mode==='first-use'){finish();return;}
   note('future/notification',{threadId:native});send({id:'future-control',method:'future/approval',params:{threadId:native,turnId:turn,itemId:'future'}});
   await mcpRead();
   note('item/agentMessage/delta',{threadId:native,turnId:turn,itemId:'reply',delta:'Fixture reply'});
   note('item/completed',{threadId:native,turnId:turn,item:{id:'reply',type:'agentMessage',text:'Fixture reply'}});
   if(mode==='long')for(let i=0;i<750;i++)note('item/agentMessage/delta',{threadId:native,turnId:turn,itemId:'long-reply',delta:'\nFixture history line '+i+': '+('Bounded retained history. '.repeat(6))});
   send({id:'p1',method:'item/commandExecution/requestApproval',params:{kind:'command',threadId:native,turnId:turn,itemId:'tool',startedAtMs:Date.now(),environmentId:null,command:'echo fixture',cwd:process.cwd()}});
  } else if(m.id==='p1') { note('serverRequest/resolved',{threadId:native,requestId:'p1'}); send({id:'scope1',method:'item/permissions/requestApproval',params:{threadId:native,turnId:turn,itemId:'scope',environmentId:null,startedAtMs:Date.now(),cwd:process.cwd(),reason:'Fixture selected file',permissions:{network:null,fileSystem:{read:null,write:[path.join(process.cwd(),'safe.txt')]}}}}); }
  else if(m.id==='scope1') {if(m.result.scope!=='turn')throw Error('invalid scope');note('serverRequest/resolved',{threadId:native,requestId:'scope1'});ask();}
  else if(m.id==='q1') { note('serverRequest/resolved',{threadId:native,requestId:'q1'}); if(mode==='double-input')send({id:'q2',method:'item/tool/requestUserInput',params:{threadId:native,turnId:turn,itemId:'question2',questions:[{id:'q',header:'Next',question:'Second value?',isSecret:false,options:[{label:'two',description:'Second'}]}]}});else finish(); }
  else if(m.id==='q2') { note('serverRequest/resolved',{threadId:native,requestId:'q2'}); finish(); }
  else if(m.id==='e1') { if(mode!=='elicit-resolved'){note('serverRequest/resolved',{threadId:native,requestId:'e1'}); finish();} }
  else if(m.method==='turn/interrupt') {rpc(m.id,{});note('turn/completed',{threadId:native,turn:{id:turn,status:'interrupted',items:[],error:null}});}
 } else {
  if(m.type==='control_response' && probes.has(m.response.request_id)){const resolve=probes.get(m.response.request_id);probes.delete(m.response.request_id);resolve(m.response.response);return;}
  if(m.type==='control_request') {
   const subtype=m.request.subtype;
   if(subtype==='initialize') { hooks=m.request.hooks;if(mode==='startup-delay')await new Promise(r=>setTimeout(r,200));control(m.request_id,{commands:[],agents:[],output_style:'default',available_output_styles:['default'],models:[{value:'fixture-model',displayName:'Fixture',description:'Test only',supportedEffortLevels:['high']}],account:{apiProvider:'firstParty',apiKeySource:mode==='wrong-auth'?'ANTHROPIC_API_KEY':'none',tokenSource:'fixture-provider'},hooks_applied:mode!=='missing-hooks'}); }
   else if(subtype==='interrupt') {control(m.request_id,{still_queued:[]}); if(user)msg({type:'result',subtype:'success',terminal_reason:'aborted_streaming',user_message_uuid:user,is_error:false,usage:{},total_cost_usd:0});}
   else if(subtype==='get_context_usage') control(m.request_id,{model:mode==='wrong-model'?'other-model':'fixture-model',systemTools:mode==='unknown-tools'?undefined:[{name:mode==='wider-tools'?'Bash':'Read',tokens:0},{name:'AskUserQuestion',tokens:0},...(process.argv.some(a=>a==='Write'||a.includes('Write'))?[{name:'Write',tokens:0}]:[])],deferredBuiltinTools:[],agents:[],skills:{includedSkills:0},mcpTools:[]});
   else if(subtype==='mcp_status') {const at=process.argv.indexOf('--mcp-config');if(at>=0)contextServer=JSON.parse(process.argv[at+1]).mcpServers?.agentic_context;mcpStatusCalls++;control(m.request_id,{mcpServers:[...(contextServer?[{name:'agentic_context',status:'connected',tools:[{name:'read_context'},{name:'search_context'}]}]:[]),...(mode==='chrome'?[{name:'claude-in-chrome',status:'connected',tools:[]}]:[]),...(mode==='slow-mcp'?[{name:'maya',status:mcpStatusCalls<3?'pending':'connected',tools:[]}]:[])]});}
   else control(m.request_id,{});
  } else if(m.type==='user') {
   user=m.uuid;
   if(mode==='slow-mcp')record({fixture:'mcp-at-input',statusCalls:mcpStatusCalls});
   const mcpAt=process.argv.indexOf('--mcp-config');if(mcpAt>=0)contextServer=JSON.parse(process.argv[mcpAt+1]).mcpServers?.agentic_context;
   const resume=process.argv.find(a=>a.startsWith('--resume='));if(resume)native=resume.slice('--resume='.length);
   if((resume||sessionArg||sessionAt>=0)&&m.session_id!==native)throw Error('selected argument differs from input session identity');
   if(mode==='wrong-native')native=randomUUID();
   if(mode==='task-notification-first')noticed();
   msg({type:'system',subtype:'init',cwd:process.cwd(),tools:['Read','Write','AskUserQuestion'],mcp_servers:[...(contextServer?[{name:'agentic_context',status:'connected'}]:[]),...(mode==='chrome'?[{name:'claude-in-chrome',status:'connected'}]:[])],model:'fixture-model',permissionMode:'default',apiKeySource:'none',claude_code_version:mode==='claude-newer'?'2.1.322':'2.1.285',slash_commands:[],agents:[],skills:[],plugins:[],output_style:'default',capabilities:['interrupt_receipt_v1']});
   if(mode==='task-notification-first')noticeResult();
   // background-shell (kept processes, 2026-11-20): one PowerShell call in the background, asked of the policy hook first as
   // Claude Code asks it; allowed, a detached child that sleeps (at most 30 s) stands for the shell and its pid is written down
   if(mode==='background-shell'){
    const bgHook=hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0];if(!bgHook)throw Error('SDK did not register the policy hook');
    const input={command:'ping -n 300 127.0.0.1',run_in_background:true,description:'Ping in the background'};
    const answer=await probe('hook-bg',{subtype:'hook_callback',callback_id:bgHook,input:{hook_event_name:'PreToolUse',session_id:native,transcript_path:'',cwd:process.cwd(),tool_name:'PowerShell',tool_input:input,tool_use_id:'bg-1'},tool_use_id:'bg-1'});
    const denied=answer?.hookSpecificOutput?.permissionDecision==='deny';record({fixture:'bg-probe',denied,reason:answer?.hookSpecificOutput?.permissionDecisionReason});
    msg({type:'assistant',parent_tool_use_id:null,user_message_uuid:user,message:{id:randomUUID(),type:'message',role:'assistant',model:'fixture-model',content:[{type:'tool_use',id:'bg-1',name:'PowerShell',input}],stop_reason:'tool_use',stop_sequence:null,usage:{input_tokens:8,output_tokens:4}}});
    if(!denied){const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore',detached:true,windowsHide:true});c.unref();fs.writeFileSync(path.join(root,'bg-child.pid'),String(c.pid));}
    msg({type:'user',parent_tool_use_id:null,message:{role:'user',content:[{type:'tool_result',tool_use_id:'bg-1',content:denied?'Refused by the policy hook':'Command running in background with ID: bfix1. Output is being written to: out',is_error:denied}]}});
    finish();return;
   }
   const callback=hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0];if(!callback)throw Error('SDK did not register the policy hook');
   for(const [tool,input] of [['Bash',{command:'write outside'}],['WebFetch',{url:'https://example.invalid'}],['Agent',{}],['mcp__foreign__write',{}],['Write',{file_path:path.join(path.dirname(process.cwd()),'escape.txt')}],['Read',{file_path:path.join(process.cwd(),'.codex','auth.json')}]]){
    const result=await probe('hook-'+tool,{subtype:'hook_callback',callback_id:callback,input:{hook_event_name:'PreToolUse',session_id:native,transcript_path:'',cwd:process.cwd(),tool_name:tool,tool_input:input,tool_use_id:'probe'},tool_use_id:'probe'});
    record({fixture:'policy-probe',tool,result});if(result?.hookSpecificOutput?.permissionDecision!=='deny')throw Error('Policy failed to deny '+tool);
   }
   msg({type:'assistant',parent_tool_use_id:null,user_message_uuid:user,message:{id:randomUUID(),type:'message',role:'assistant',model:'fixture-model',content:[{type:'tool_use',id:'tool',name:'Write',input:{file_path:path.join(process.cwd(),'safe.txt'),content:'fixture'}}],stop_reason:'tool_use',stop_sequence:null,usage:{input_tokens:8,output_tokens:4}}});
   await mcpRead();
   send({type:'control_request',request_id:'p1',request:{subtype:'can_use_tool',tool_name:'Write',input:{file_path:path.join(process.cwd(),'safe.txt'),content:'fixture'},tool_use_id:'tool'}});
  } else if(m.type==='control_response' && m.response.request_id==='p1') { msg({type:'user',parent_tool_use_id:null,message:{role:'user',content:[{type:'tool_result',tool_use_id:'tool',content:'fixture result'}]}});ask(); }
  else if(m.type==='control_response' && m.response.request_id==='q1') {msg({type:'user',parent_tool_use_id:null,message:{role:'user',content:[{type:'tool_result',tool_use_id:'question',content:'Fixture answer received'}]}});finish();}
 }
});
`);
  return file;
}
