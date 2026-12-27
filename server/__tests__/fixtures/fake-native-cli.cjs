/* global require, process, console, fixture */
/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require('node:fs');
const { createInterface } = require('node:readline');
const args = process.argv.slice(2);
const conversation = args.find(arg => arg.startsWith('--conversation='));
if (conversation) {
  const id = conversation.slice('--conversation='.length);
  const event = (name, detail) => console.log(JSON.stringify({ event: name, ...detail }));
  event('init', { conversation_id: id, init: { cwd: process.cwd(), permission_mode: 'strict' } });
  createInterface({ input: process.stdin }).once('line', line => {
    const text = JSON.parse(line).message.content[0].text;
    fs.writeFileSync(fixture.log, JSON.stringify({ id, cwd: process.cwd(), args, text }));
    if (fixture.delivery === 'warning' || fixture.delivery === 'failed') {
      console.error('warning: --mode plan has no effect while slash command expansion is disabled.');
    }
    const recorded = fixture.delivery === 'mismatch' ? text.replaceAll('\r\n', '\n') : text;
    const metadata = 'The current local time is: 2026-11-28T19:46:36-05:00.\n</ADDITIONAL_METADATA>';
    const content = `<USER_REQUEST>\n${recorded}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n${fixture.delivery === 'unknown-shape' ? 'Unknown field.\n' : ''}${metadata}`;
    fs.appendFileSync(fixture.transcript, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content }) + '\n');
    if (fixture.delivery === 'failed') event('result', { conversation_id: id, result: { status: 'ERROR', error: 'Provider rejected the turn' } });
    else if (fixture.delivery !== 'missing-result') event('result', {
      ...(fixture.delivery === 'wrong-id' ? { conversation_id: 'different-conversation' } : fixture.delivery === 'warning' ? { conversation_id: id } : {}),
      result: { status: 'SUCCESS' },
    });
    if (fixture.delivery === 'exit-failed') process.exitCode = 7;
  });
} else {
  const id = args[args.indexOf('--resume') + 1];
  const text = fs.readFileSync(args[args.indexOf('--prompt-file') + 1], 'utf8');
  fs.writeFileSync(fixture.log, JSON.stringify({ id, cwd: process.cwd(), args, text }));
  if (fixture.delivery === 'failed') {
    console.error('Provider rejected the turn');
    process.exitCode = 7;
  } else {
    if (fixture.delivery === 'rewritten' || fixture.delivery === 'old-receipt') {
      const seed = { type: 'user', content: fixture.delivery === 'old-receipt' ? text : 'Seed', prompt_index: 0 };
      const records = fixture.delivery === 'rewritten' ? [seed, { type: 'user', content: text, prompt_index: 1 }] : [seed];
      fs.writeFileSync(fixture.transcript, records.map(record => JSON.stringify(record)).join('\n') + '\n');
    } else if (fixture.delivery !== 'held') fs.appendFileSync(fixture.transcript, JSON.stringify({ type: 'user', content: text }) + '\n');
    console.log('Private reply');
  }
}
