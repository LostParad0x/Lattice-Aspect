import { expect, it, vi } from 'vitest';
vi.hoisted(() => { process.kill = (() => { throw Error('Host termination forbidden'); }) as typeof process.kill; globalThis.fetch = (() => { throw Error('Network forbidden'); }) as typeof fetch; });
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { tmpDir } from './helpers.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { ClaudeManagedAdapter, claudeFileResult } from '../agents/managed/claude.js';

it('tells a file tool\'s results apart by the check and the result\'s own is_error, never its words', () => {
  const allowed = { name: 'Edit', allowed: true }, denied = { name: 'Edit', allowed: false };
  expect(claudeFileResult('Edit', allowed, false)).toBe('checked');
  expect(claudeFileResult('Edit', allowed, true)).toBe('checked');
  expect(claudeFileResult('Edit', denied, true)).toBe('checked');
  // no check at all: an error is Claude Code's own refusal before asking; anything else is the guard's
  for (const tool of ['Read', 'Write', 'Edit']) {
    expect(claudeFileResult(tool, undefined, true)).toBe('refused-by-claude');
    expect(claudeFileResult(tool, undefined, false)).toBe('unchecked');
  }
  // a refused call reported as a success, or a check of another tool under this call's id, stays the guard's
  expect(claudeFileResult('Edit', denied, false)).toBe('unchecked');
  expect(claudeFileResult('Edit', { name: 'Read', allowed: true }, false)).toBe('unchecked');
  expect(claudeFileResult('Edit', { name: 'Read', allowed: true }, true)).toBe('unchecked');
  expect(claudeFileResult('Bash', undefined, false)).toBe('checked');
  expect(claudeFileResult(undefined, undefined, false)).toBe('checked');
});

it.each(['matched', 'unrelated'] as const)('Claude policy stop drains an exact terminal receipt: %s', async mode => {
  const root = tmpDir('pilot-stop-'), script = runtimeFixture(root, 'claude');
  let source = fs.readFileSync(script, 'utf8');
  source = source.replace("permissionMode:'default',apiKeySource:'none'", "permissionMode:'acceptEdits',apiKeySource:'none'");
  const from = source.indexOf('   const callback=hooks?.PreToolUse');
  const to = source.indexOf("  } else if(m.type==='control_response'", from);
  source = source.slice(0, from) + `   // Policy stop must still deny a permission callback racing the interrupt.
   const denied=await probe('late-tool',{subtype:'can_use_tool',tool_name:'Write',input:{file_path:path.join(root,'safe.txt'),content:'not written'},tool_use_id:'late-tool'});
   record({fixture:'late-permission',result:denied});
   return;
` + source.slice(to);
  source = source.replace("else if(subtype==='interrupt') {control(m.request_id,{still_queued:[]}); if(user)msg({type:'result',subtype:'success',terminal_reason:'aborted_streaming',user_message_uuid:user,is_error:false,usage:{},total_cost_usd:0});}", `else if(subtype==='interrupt') {control(m.request_id,{still_queued:[]}); if(user)setTimeout(()=>msg({type:'result',subtype:'success',terminal_reason:'aborted_streaming',user_message_uuid:${mode === 'matched' ? 'user' : "'unrelated'"},is_error:false,usage:{},total_cost_usd:0}),100);}`);
  fs.writeFileSync(script, source);
  const adapter = new ClaudeManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, { ...process.env, AOS_FIXTURE_ROOT: root, CLAUDE_CONFIG_DIR: root }, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' });
  let requests = 0, acknowledged = 0;
  const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'Synthetic', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } }, { binding() {}, event() {}, resolved() {}, acknowledged() { acknowledged++; }, request() { requests++; } });
  try {
    const result = await handle.done;
    expect(result.state).toBe(mode === 'matched' ? 'failed' : 'unknown');
    expect(result.error).toContain(mode === 'matched' ? 'interactive permissions' : 'does not identify');
  } finally { await handle.close(); await handle.exited; }
  expect(requests).toBe(0); expect(acknowledged).toBe(mode === 'matched' ? 1 : 0);
  const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(calls.filter(c => c.type === 'user')).toHaveLength(1);
  expect(calls.filter(c => c.request?.subtype === 'interrupt')).toHaveLength(1);
  expect(calls.find(c => c.fixture === 'late-permission')?.result).toMatchObject({ behavior: 'deny', interrupt: true });
  expect(fs.existsSync(path.join(root, 'safe.txt'))).toBe(false);
}, 15000);

// 'denied-error-result' (2026-10-10, live): a refused call's own error result carries the refusal, not file content, and the turn continues.
it.each(['pre-init', 'denied-result', 'denied-error-result', 'allowed-result', 'capacity-denial'] as const)('pilot callback policy is authoritative: %s', async mode => {
  const root = tmpDir('pilot-callback-'), script = runtimeFixture(root, 'claude');
  let source = fs.readFileSync(script, 'utf8').replace('const root = process.env.AOS_FIXTURE_ROOT;', `const root = ${JSON.stringify(root)};`);
  source = source.replace("else if(subtype==='get_context_usage')", "else if(subtype==='get_hooks_listing') control(m.request_id,{hooks:[],policy:{disabledByPolicy:false,managedOnly:false,pluginOnly:false,allDisabled:false,policyHookCount:0},safeMode:{managedHooksStillApply:false}});\n   else if(subtype==='get_context_usage')");
  source = source.replace("systemTools:mode===", "memoryFiles:[],systemTools:mode===");
  source = source.replace("tools:['Read','Write','AskUserQuestion']", "tools:['Read','Write','Edit','AskUserQuestion']");
  const initAt = source.indexOf("   msg({type:'system',subtype:'init'");
  const hookAt = source.indexOf('   const callback=hooks?.PreToolUse', initAt);
  const endAt = source.indexOf("  } else if(m.type==='control_response'", hookAt);
  const init = source.slice(initAt, hookAt);
  const callback = `   const callback=hooks.PreToolUse[0].hookCallbackIds[0];
   const args={file_path:path.join(${mode === 'denied-result' || mode === 'denied-error-result' ? 'path.dirname(root)' : 'root'},'safe.txt'),content:'synthetic'};
   const checked=await probe('checked',{subtype:'hook_callback',callback_id:callback,input:{hook_event_name:'PreToolUse',session_id:native,transcript_path:'',cwd:root,tool_name:'Write',tool_input:args,tool_use_id:'file'},tool_use_id:'file'});
   record({fixture:'checked',result:checked});
${mode === 'capacity-denial' ? `   for(let i=0;i<999;i++)await probe('capacity-'+i,{subtype:'hook_callback',callback_id:callback,input:{hook_event_name:'PreToolUse',session_id:native,transcript_path:'',cwd:root,tool_name:'Write',tool_input:args,tool_use_id:'capacity-'+i},tool_use_id:'capacity-'+i});
   await probe('last-denial',{subtype:'hook_callback',callback_id:callback,input:{hook_event_name:'PreToolUse',session_id:native,transcript_path:'',cwd:root,tool_name:'Write',tool_input:{...args,file_path:path.join(path.dirname(root),'outside.txt')},tool_use_id:'file'},tool_use_id:'file'});
` : ''}
`;
  const before = mode === 'pre-init' ? callback + `   const permission=await probe('early-permission',{subtype:'can_use_tool',tool_name:'Write',input:args,tool_use_id:'file'});record({fixture:'early-permission',result:permission});\n` + init : init + '   await new Promise(r=>setTimeout(r,25));\n' + callback;
  const result = mode === 'pre-init' ? '' : `   msg({type:'assistant',user_message_uuid:user,message:{content:[{type:'tool_use',id:'file',name:'Write',input:args}]}});
   msg({type:'user',message:{content:[{type:'tool_result',tool_use_id:'file',${mode === 'denied-error-result' ? "is_error:true,content:'Hook PreToolUse denied this tool'" : "content:'runtime claims success'"}}]}});
`;
  source = source.slice(0, initAt) + before + result + '   finish();\n' + source.slice(endAt);
  fs.writeFileSync(script, source);
  const profile = { home: root, userHome: root, tempDir: root, executableSha256: createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex') };
  const adapter = new ClaudeManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, process.env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' }, profile);
  let requests = 0, binding = 0;
  const events: any[] = [];
  const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'Synthetic', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } }, { binding() { binding++; }, event(e: any) { events.push(e); }, resolved() {}, acknowledged() {}, request() { requests++; } });
  const stopped = ['denied-result', 'capacity-denial'].includes(mode);
  try {
    const result = await handle.done;
    // 2026-12-01: the guard ends the turn failed with its reason (policy stop, drained receipt), no longer unknown
    expect(result.state).toBe(stopped ? 'failed' : 'finished');
    if (stopped) expect(result.error).toContain('without an allowed scoped policy callback');
  } finally { await handle.close(); await handle.exited; }
  const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  if (stopped) {
    // the stopped call carries a recorded result, without the content the runtime claimed, and Claude was interrupted
    const done = events.find(e => e.itemId === 'file' && e.detail?.phase === 'completed');
    expect(done.detail).toMatchObject({ error: true, unchecked: true });
    expect(done.text).not.toContain('runtime claims success');
    expect(calls.filter(c => c.request?.subtype === 'interrupt')).toHaveLength(1);
  }
  expect(calls.filter(c => c.type === 'user')).toHaveLength(1);
  expect(binding).toBe(1); expect(requests).toBe(0);
  const checked = calls.find(c => c.fixture === 'checked')?.result;
  if (['allowed-result', 'capacity-denial'].includes(mode)) expect(checked.hookSpecificOutput.updatedInput.file_path).toBe(path.join(root, 'safe.txt'));
  else expect(checked.hookSpecificOutput.permissionDecision).toBe('deny');
  if (mode === 'pre-init') expect(calls.find(c => c.fixture === 'early-permission')?.result).toMatchObject({ behavior: 'deny', interrupt: true });
  expect(fs.existsSync(path.join(root, 'safe.txt'))).toBe(false);
}, 15000);

// 2026-12-01, first real turn: an Edit whose old_string and new_string were the same came back from Claude Code as its own
// error result, 3 ms after it was proposed, with no PreToolUse call (Claude Code checks a tool's input before its hooks).
// claude-refused: that call's failed result, in Claude's words, and the turn goes on to a checked call and finishes.
// no-callback-success: a file-tool result that reports success with no check behind it still stops the turn, now failed.
it.each(['claude-refused', 'no-callback-success'] as const)('a file-tool result the check never saw: %s', async mode => {
  const root = tmpDir('pilot-unseen-'), script = runtimeFixture(root, 'claude');
  let source = fs.readFileSync(script, 'utf8').replace('const root = process.env.AOS_FIXTURE_ROOT;', `const root = ${JSON.stringify(root)};`);
  source = source.replace("else if(subtype==='get_context_usage')", "else if(subtype==='get_hooks_listing') control(m.request_id,{hooks:[],policy:{disabledByPolicy:false,managedOnly:false,pluginOnly:false,allDisabled:false,policyHookCount:0},safeMode:{managedHooksStillApply:false}});\n   else if(subtype==='get_context_usage')");
  source = source.replace("systemTools:mode===", "memoryFiles:[],systemTools:mode===");
  source = source.replace("tools:['Read','Write','AskUserQuestion']", "tools:['Read','Write','Edit','AskUserQuestion']");
  const initAt = source.indexOf("   msg({type:'system',subtype:'init'");
  const hookAt = source.indexOf('   const callback=hooks?.PreToolUse', initAt);
  const endAt = source.indexOf("  } else if(m.type==='control_response'", hookAt);
  const init = source.slice(initAt, hookAt);
  const same = { file_path: path.join(root, 'app.js'), old_string: "const greeting = 'Hello, Lattice';", new_string: "const greeting = 'Hello, Lattice';" };
  const body = `   await new Promise(r=>setTimeout(r,25));
   msg({type:'assistant',user_message_uuid:user,message:{content:[{type:'tool_use',id:'noop',name:'Edit',input:${JSON.stringify(same)}}]}});
   msg({type:'user',message:{content:[{type:'tool_result',tool_use_id:'noop',${mode === 'claude-refused' ? "is_error:true,content:'<tool_use_error>No changes to make: old_string and new_string are exactly the same.</tool_use_error>'" : "content:'The file app.js has been updated successfully.'"}}]}});
${mode === 'claude-refused' ? `   const callback=hooks.PreToolUse[0].hookCallbackIds[0];
   const args={file_path:path.join(root,'safe.txt'),content:'synthetic'};
   const checked=await probe('checked',{subtype:'hook_callback',callback_id:callback,input:{hook_event_name:'PreToolUse',session_id:native,transcript_path:'',cwd:root,tool_name:'Write',tool_input:args,tool_use_id:'next'},tool_use_id:'next'});
   record({fixture:'checked',result:checked});
   msg({type:'assistant',user_message_uuid:user,message:{content:[{type:'tool_use',id:'next',name:'Write',input:args}]}});
   msg({type:'user',message:{content:[{type:'tool_result',tool_use_id:'next',content:'runtime claims success'}]}});
` : ''}   finish();
`;
  source = source.slice(0, initAt) + init + body + source.slice(endAt);
  fs.writeFileSync(script, source);
  const profile = { home: root, userHome: root, tempDir: root, executableSha256: createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex') };
  const adapter = new ClaudeManagedAdapter({ path: process.execPath, prefixArgs: [script], needsShell: false }, process.env, { apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'fixture-provider' }, profile);
  const events: any[] = [];
  let requests = 0;
  const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'Synthetic', config: { model: 'fixture-model', policy: 'workspace', trustRuntime: true } }, { binding() {}, event(e: any) { events.push(e); }, resolved() {}, acknowledged() {}, request() { requests++; } });
  let result: Awaited<typeof handle.done> | undefined;
  try { result = await handle.done; } finally { await handle.close(); await handle.exited; }
  const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const noop = events.find(e => e.itemId === 'noop' && e.detail?.phase === 'completed');
  expect(requests).toBe(0);
  if (mode === 'claude-refused') {
    expect(result?.state).toBe('finished');
    expect(noop).toMatchObject({ kind: 'change', text: 'No changes to make: old_string and new_string are exactly the same.', detail: { error: true, refusedBy: 'claude-code' } });
    expect(noop.detail.unchecked).toBeUndefined();
    // the next call was checked as every call is, and the turn ran to its own end with no interrupt
    expect(calls.find(c => c.fixture === 'checked')?.result.hookSpecificOutput.updatedInput.file_path).toBe(path.join(root, 'safe.txt'));
    expect(events.find(e => e.itemId === 'next' && e.detail?.phase === 'completed')?.detail.error).toBe(false);
    expect(calls.filter(c => c.request?.subtype === 'interrupt')).toHaveLength(0);
  } else {
    expect(result?.state).toBe('failed');
    expect(result?.error).toContain('without an allowed scoped policy callback');
    expect(noop.detail).toMatchObject({ error: true, unchecked: true });
    expect(noop.text).not.toContain('updated successfully');
    expect(calls.filter(c => c.request?.subtype === 'interrupt')).toHaveLength(1);
  }
}, 15000);
