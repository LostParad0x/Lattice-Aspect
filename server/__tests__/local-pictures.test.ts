import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
// What these tests check is what a Local · Strata turn sends of a picture, not the repository observation around each turn
// (local-teammate.test.ts says why it is answered at once there too).
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { LocalManagedAdapter } from '../agents/managed/local.js';
import { parseModelList, parseProps, type ChatImageRef, type ChatMessage } from '../agents/managed/local-client.js';
import { fitConversation, PICTURE_PART } from '../agents/managed/local-context.js';
import { learnPictureScale, pictureAllowance, pictureCost, pictureSize, readPicture, PICTURE_BYTES, PICTURE_FLOOR } from '../agents/managed/local-pictures.js';
import { pictureNoteOf } from '../../shared/picture-note.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { startStandIn, STANDIN_MODEL } from './local-standin.js';
import { testApp, tmpDir, waitFor } from './helpers.js';

/**
 * A local agent sees a picture (2026-11-23, docs/LOCAL-MODELS.md "27. A local agent sees a picture"): a picture attached to a
 * Local · Strata conversation goes to the model as an OpenAI image part when its server says the model takes pictures (its
 * model list, else llama.cpp's /props), and as its path, said once, when it does not; counted against the window by an
 * allowance until the server's own count replaces it; left out of re-sent history once it falls out of the fitted window.
 * Stand-in servers only (local-standin.ts): nothing here reaches a real model server.
 */
const MODEL = `strata:${STANDIN_MODEL}`;
/** A 1 by 1 PNG (70 bytes). */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
/** A PNG of the given size whose bytes pass the store's sniff: a header, one filler chunk of `pad` bytes, and the end. */
function png(width: number, height: number, pad = 0): Buffer {
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); return Buffer.concat([len, Buffer.from(type), data, Buffer.alloc(4)]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.alloc(16))), ...(pad ? [chunk('tEXt', Buffer.alloc(pad, 0x61))] : []), chunk('IEND', Buffer.alloc(0))]);
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function fixture(stand: Parameters<typeof startStandIn>[0] = {}) {
  const standin = await startStandIn(stand);
  const h = testApp();
  const local = new LocalManagedAdapter({ url: standin.url, keyEnv: 'AOS_TEST_NO_KEY', dataDir: h.config.dataDir });
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, attachments: h.ctx.attachments, adapters: { local }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  cleanup.push(async () => { await managed.shutdown(); managed.detachForQuit(false); await standin.close(); });
  const create = (config: Partial<ManagedConfig> = {}) => managed.create({ idempotencyKey: randomUUID(), provider: 'local', title: 'Local eyes', config: { model: MODEL, policy: 'review', access: 'restricted', trustRuntime: true, ...config } });
  const attach = async (id: string, name: string, bytes: Buffer) => (await h.ctx.attachments.add('managed', id, name, new Uint8Array(bytes))).id;
  /** Sends and waits until the turn has ended and its slot and custody are let go. */
  const turn = async (id: string, text: string, attachments?: string[]) => {
    const sent = await managed.send(id, { idempotencyKey: randomUUID(), text, ...(attachments ? { attachments } : {}) });
    await waitFor(() => { const a = managed.snapshot(id).actions.find(x => x.id === sent.id); return a && (a.terminalResult || ['failed', 'cancelled'].includes(a.delivery)) ? true : undefined; }, 30_000);
    await waitFor(() => (managed.custody.get(id)?.state === 'released' && !managed.get(id).activeAction && !h.ctx.providers.runner.running().length) || undefined, 15_000);
    return { session: managed.get(id), action: managed.snapshot(id).actions.find(x => x.id === sent.id)! };
  };
  const saved = (id: string) => JSON.parse(fs.readFileSync(path.join(h.config.dataDir, 'local-conversations', `${managed.get(id).binding.nativeId}.json`), 'utf8'));
  const chats = () => standin.requests.filter(r => r.path === '/v1/chat/completions');
  const lastUser = (body: any) => [...body.messages].reverse().find((m: any) => m.role === 'user');
  const notes = (id: string) => managed.snapshot(id).events.flatMap(e => { const n = e.kind === 'state' ? pictureNoteOf(e.detail) : undefined; return n ? [n] : []; });
  const diagnostics = (id: string) => managed.snapshot(id).events.filter(e => e.kind === 'diagnostic').map(e => e.text);
  return { h, standin, managed, create, attach, turn, saved, chats, lastUser, notes, diagnostics };
}

describe('whether the model takes pictures, from the server itself', () => {
  it('reads the model list: architecture.input_modalities, else llama.cpp\'s models[].capabilities; nothing said is undefined, never a guess from the name', () => {
    expect(parseModelList({ data: [{ id: 'a', architecture: { input_modalities: ['text', 'image'] } }, { id: 'b', architecture: { input_modalities: ['text'] } }, { id: 'qwen2.5-vl-7b' }] })).toEqual([
      { id: 'a', loaded: true, images: true }, { id: 'b', loaded: true, images: false }, { id: 'qwen2.5-vl-7b', loaded: true },
    ]);
    expect(parseModelList({ models: [{ name: 'g', model: 'g', capabilities: ['completion', 'multimodal'] }, { name: 'h', model: 'h', capabilities: ['completion'] }], data: [{ id: 'g' }, { id: 'h' }] }).map(m => m.images)).toEqual([true, false]);
    expect(parseProps({ modalities: { vision: true, audio: false } })).toBe(true);
    expect(parseProps({ modalities: { vision: false } })).toBe(false);
    expect(parseProps({ default_generation_settings: {} })).toBeUndefined();
    expect(parseProps(null)).toBeUndefined();
  });
});

describe('a picture\'s size and its allowance', () => {
  it('reads PNG, JPEG and WebP sizes from their headers; the allowance is a token per 16 by 16 pixels within 2,880 and 16,384', () => {
    expect(pictureSize(PNG)).toEqual({ width: 1, height: 1 });
    expect(pictureSize(png(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    // a JPEG: SOI, an APP0 segment, then SOF0 with height 600 and width 800
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0x01, 0x22, 0x00, 0xff, 0xd9]);
    expect(pictureSize(jpeg)).toEqual({ width: 800, height: 600 });
    const vp8x = Buffer.alloc(30); vp8x.write('RIFF', 0); vp8x.write('WEBP', 8); vp8x.write('VP8X', 12); vp8x.writeUIntLE(1023, 24, 3); vp8x.writeUIntLE(767, 27, 3);
    expect(pictureSize(vp8x)).toEqual({ width: 1024, height: 768 });
    const vp8l = Buffer.alloc(30); vp8l.write('RIFF', 0); vp8l.write('WEBP', 8); vp8l.write('VP8L', 12); vp8l[20] = 0x2f; vp8l.writeUInt32LE((640 - 1) | ((480 - 1) << 14), 21);
    expect(pictureSize(vp8l)).toEqual({ width: 640, height: 480 });
    expect(pictureSize(Buffer.from('not a picture at all, not at all'))).toBeUndefined();
    expect(pictureAllowance(1, 1)).toBe(2_880);
    expect(pictureAllowance(1920, 1080)).toBe(120 * 68);
    expect(pictureAllowance(4000, 3000)).toBe(16_384);
    expect(pictureAllowance()).toBe(16_384);
    expect(pictureCost({ allowance: 2_880 })).toBe(2_880);
    expect(pictureCost({ allowance: 2_880 }, 0.01)).toBe(PICTURE_FLOOR);
  });

  it('the scale a server\'s count teaches: what it counted less the words at the measured ratio, over the allowances, bounded', () => {
    expect(learnPictureScale(1_000 + 2_000, 6_000, 3, [2_880])).toBeCloseTo(1_000 / 2_880, 5);
    expect(learnPictureScale(100, 6_000, 3, [2_880])).toBeCloseTo(PICTURE_FLOOR / 2_880, 5);
    expect(learnPictureScale(1_000_000, 6_000, 3, [2_880])).toBe(4);
    expect(learnPictureScale(0, 6_000, 3, [2_880])).toBeUndefined();
  });

  it('reads a picture only from the send\'s attachment folder, only an ordinary file, within the bound, and only when its bytes are the type it was attached as', () => {
    const dir = tmpDir('aos-pic-'), root = path.join(dir, 'attachments'), file = path.join(root, '0123456789ab-shot.png');
    fs.mkdirSync(root); fs.writeFileSync(file, PNG);
    const ok = readPicture({ path: file, type: 'image/png' }, [root]);
    expect(ok).toEqual({ ref: { path: file, type: 'image/png', name: 'shot.png', bytes: 70, allowance: 2_880 }, data: `data:image/png;base64,${PNG.toString('base64')}` });
    expect(readPicture({ path: file, type: 'image/png' }, [path.join(dir, 'elsewhere')])).toEqual({ problem: 'shot.png is not in this message\'s attachment folder, so it was not sent as a picture.' });
    expect(readPicture({ path: file, type: 'image/jpeg' }, [root])).toEqual({ problem: 'shot.png is no longer the image/jpeg it was when it was attached, so it was not sent as a picture.' });
    expect(readPicture({ path: path.join(root, 'gone.png'), type: 'image/png' }, [root])).toEqual({ problem: 'gone.png is no longer kept, so it was not sent as a picture.' });
    const big = path.join(root, 'aaaaaaaaaaaa-big.png'); fs.writeFileSync(big, png(10, 10, PICTURE_BYTES));
    expect((readPicture({ path: big, type: 'image/png' }, [root]) as { problem: string }).problem).toMatch(/^big\.png \(4\.8 MB\) is larger than the 4\.8 MB Lattice Aspect sends to a model as a picture, so it reached the model as its path only\. Lattice Aspect cannot make a picture smaller; attach a smaller copy for the model to see it\.$/);
  });
});

describe('fitting a conversation with pictures to the window', () => {
  const SYSTEM: ChatMessage = { role: 'system', content: 'You are a coding agent.' };
  const ref = (name: string): ChatImageRef => ({ path: `C:\\Users\\you\\attachments\\${name}`, type: 'image/png', name, bytes: 70, allowance: 2_880 });
  const cost = { cost: (r: ChatImageRef) => pictureCost(r) };
  const fit = (messages: ChatMessage[], tokens: number | undefined, pictures = true) => fitConversation({ messages, marks: { shortened: 0, dropped: 0 }, ...(tokens ? { window: { tokens, source: 'server' as const } } : {}), perToken: 3, toolsChars: 0, who: 'Strata at 127.0.0.1:8081', ...(pictures ? { pictures: cost } : {}) });

  it('carries the current message\'s pictures as image parts after its words, counted at their allowance; a model that takes none gets the words alone', () => {
    const msgs: ChatMessage[] = [SYSTEM, { role: 'user', content: 'What is this?', images: [ref('a.png'), ref('b.png')] }];
    const f = fit(msgs, 100_000);
    expect(f.messages[1]).toEqual({ role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: `${PICTURE_PART}1:0` } }, { type: 'image_url', image_url: { url: `${PICTURE_PART}1:1` } }] });
    expect(f.pictures).toEqual({ sent: 2, chars: 2 * 2_880 * 3, leftOut: 0 });
    expect(f.tokens).toBeGreaterThan(2 * 2_880);
    const none = fit(msgs, 100_000, false);
    expect(none.messages[1]).toEqual({ role: 'user', content: 'What is this?' });
    expect(none.pictures).toEqual({ sent: 0, chars: 0, leftOut: 0 });
  });

  it('a conversation without pictures is fitted exactly as before, pictures offered or not', () => {
    const msgs: ChatMessage[] = [SYSTEM, { role: 'user', content: 'Hello.' }, { role: 'assistant', content: 'Hi.' }, { role: 'user', content: 'Again.' }];
    const a = fit(msgs, 2_000), b = fit(msgs, 2_000, false);
    expect(JSON.stringify(a.messages)).toBe(JSON.stringify(b.messages));
    expect([a.chars, a.tokens, a.fits]).toEqual([b.chars, b.tokens, b.fits]);
  });

  it('a picture that does not fit beside the instructions is refused (fits false), never sent over the window', () => {
    const f = fit([SYSTEM, { role: 'user', content: 'Look.', images: [ref('wide.png')] }], 3_000);
    expect(f.fits).toBe(false);
    expect(f.overBy).toBeGreaterThan(0);
  });

  it('an earlier message\'s picture falls out first, oldest first, leaving its words and a note; the marks keep it out of later requests', () => {
    const big = 'x'.repeat(100);
    const msgs: ChatMessage[] = [SYSTEM, { role: 'user', content: 'First, this picture.', images: [ref('old.png')] }, { role: 'assistant', content: 'A dot.' }, { role: 'user', content: `Now this: ${big}` }, { role: 'assistant', content: 'Read.' }, { role: 'user', content: 'And now?', images: [ref('new.png')] }];
    // the window holds the newest picture and the words, not the old picture too
    const f = fit(msgs, 6_250);
    expect(f.fits).toBe(true);
    expect(f.messages[1]).toEqual({ role: 'user', content: 'First, this picture.\n\n[Lattice Aspect left out the picture attached to this message (old.png) to fit the model\'s window. The user can attach it again for you to see.]' });
    expect((f.messages.at(-1) as { content: unknown[] }).content).toHaveLength(2);
    expect(f.pictures).toEqual({ sent: 1, chars: 2_880 * 3, leftOut: 1 });
    expect(f.marks.shortened).toBeGreaterThan(1);
    // the next request, from the saved marks, still leaves it out though it would fit now
    const later = fitConversation({ messages: [...msgs, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'short' }], marks: f.marks, window: { tokens: 200_000, source: 'server' }, perToken: 3, toolsChars: 0, who: 'Strata', pictures: cost });
    expect((later.messages[1] as { content: unknown }).content).toMatch(/left out the picture attached to this message \(old\.png\)/);
    expect(later.pictures).toEqual({ sent: 1, chars: 2_880 * 3, leftOut: 1 });
  });

  it('a turn left out takes its pictures with it, and its line in the note says how many it had', () => {
    const big = 'y'.repeat(12_000);
    const msgs: ChatMessage[] = [SYSTEM, { role: 'user', content: 'Two pictures.', images: [ref('one.png'), ref('two.png')] }, { role: 'assistant', content: 'Two dots.' }, { role: 'user', content: `Then ${big}` }, { role: 'assistant', content: `Long ${big}` }, { role: 'user', content: 'Now?' }];
    const f = fit(msgs, 9_000);
    expect(f.fits).toBe(true);
    expect(f.marks.dropped).toBeGreaterThan(0);
    expect((f.messages[0] as { content: string }).content).toContain('- "Two pictures." (with 2 pictures) → "Two dots."');
    expect(f.pictures.leftOut).toBe(2);
  });
});

describe('a Local · Strata turn with a picture, against stand-in servers', () => {
  it('a model whose list says it takes images: the picture goes as an image_url data part after the words, the conversation shows it was seen, and the stored conversation keeps a reference, not the bytes', async () => {
    const f = await fixture({ strict: true, inputModalities: ['text', 'image'], imageTokens: 1_000 });
    const s = f.create();
    const shot = await f.attach(s.id, 'shot.png', PNG);
    const first = await f.turn(s.id, 'What is in this picture?', [shot]);
    expect(first.session.execution).toBe('finished');
    expect(f.standin.refused).toEqual([]);
    const body = f.chats().at(-1)!.body;
    const user = f.lastUser(body);
    expect(user.content).toHaveLength(2);
    expect(user.content[0]).toMatchObject({ type: 'text', text: expect.stringMatching(/^What is in this picture\?\n\n\[Lattice Aspect attachments · 1 file/) });
    expect(user.content[1]).toEqual({ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } });
    // no /props asked: the model list already said so
    expect(f.standin.requests.some(r => r.path === '/props')).toBe(false);
    // the conversation: one line under the message, and the same words in its record
    expect(f.notes(s.id)).toEqual([{ seen: ['shot.png'], notSeen: [], words: `Seen as a picture by ${STANDIN_MODEL}: shot.png.` }]);
    expect(f.diagnostics(s.id)).toContain(`Seen as a picture by ${STANDIN_MODEL}: shot.png.`);
    // kept as a reference; the server's count taught the scale: 1,000 tokens for an allowance of 2,880
    const saved = f.saved(s.id), stored = saved.messages.find((m: any) => m.role === 'user');
    expect(stored.images).toEqual([{ path: expect.stringMatching(/shot\.png$/), type: 'image/png', name: 'shot.png', bytes: 70, allowance: 2_880 }]);
    expect(JSON.stringify(saved)).not.toContain(PNG.toString('base64'));
    expect(saved.context.pictureScale).toMatchObject({ source: 'usage' });
    expect(saved.context.pictureScale.scale).toBeCloseTo(1_000 / 2_880, 2);
    expect(saved.context.measure).toBeUndefined();
    expect(f.managed.get(s.id).effective?.runtime.pictures).toMatch(/^sent as pictures \(Strata at 127\.0\.0\.1:\d+ says the model takes them, in its model list\)$/);

    // what the picture adds to the request, in bytes: its base64, the data URL's head and the parts' frame
    const asText = { ...body, messages: body.messages.map((m: any) => (m === user ? { role: 'user', content: user.content[0].text } : m)) };
    const added = Buffer.byteLength(JSON.stringify(body)) - Buffer.byteLength(JSON.stringify(asText));
    const base64 = 4 * Math.ceil(PNG.length / 3);
    expect(added - base64 - 'data:image/png;base64,'.length).toBe(JSON.stringify([{ type: 'text', text: '' }, { type: 'image_url', image_url: { url: '' } }]).length - 2);
    console.log(`[pictures] a ${PNG.length}-byte PNG adds ${added} bytes to the request: ${base64} of base64, ${added - base64} of data URL head and parts`);

    // the next message without a picture: the earlier picture fits, so it is sent again (the prefix stays the same); no new note
    const second = await f.turn(s.id, 'And its colour?');
    expect(second.session.execution).toBe('finished');
    const again = f.chats().at(-1)!.body.messages.filter((m: any) => m.role === 'user');
    expect(again[0].content[1]).toEqual(user.content[1]);
    expect(again[1].content).toBe('And its colour?');
    expect(f.notes(s.id)).toHaveLength(1);
  }, 60_000);

  it('a model the list says nothing of: /props decides, a vision:true there sends the picture', async () => {
    const f = await fixture({ strict: true, inputModalities: null, props: { modalities: { vision: true, audio: false } } });
    const s = f.create();
    await f.turn(s.id, 'Describe it.', [await f.attach(s.id, 'photo.png', png(1920, 1080))]);
    expect(f.standin.requests.filter(r => r.path === '/props')).toHaveLength(1);
    const user = f.lastUser(f.chats().at(-1)!.body);
    expect(user.content[1].image_url.url).toMatch(/^data:image\/png;base64,/);
    expect(f.saved(s.id).messages.find((m: any) => m.role === 'user').images[0].allowance).toBe(120 * 68);
    expect(f.managed.get(s.id).effective?.runtime.pictures).toMatch(/in its \/props\)$/);
  }, 60_000);

  it('a server with no /props and a list that says nothing: the path only, exactly as before, and the conversation is told once why', async () => {
    const f = await fixture({ strict: true, inputModalities: null });
    const s = f.create();
    await f.turn(s.id, 'What is this?', [await f.attach(s.id, 'shot.png', PNG)]);
    const user = f.lastUser(f.chats().at(-1)!.body);
    expect(typeof user.content).toBe('string');
    expect(user.content).toMatch(/shot\.png · 70 B · image\/png$/);
    expect(f.standin.requests.filter(r => r.path === '/props')).toHaveLength(1);
    const told = `${STANDIN_MODEL} cannot see pictures: Strata at 127.0.0.1:${f.standin.port} does not say it takes pictures (its model list says nothing of it, and it has no /props that does; a llama.cpp server started with the model's vision projector, --mmproj, reports it). shot.png reached it as a path in the attachments block only, which its file tools read as text.`;
    expect(f.notes(s.id)).toEqual([{ seen: [], notSeen: ['shot.png'], words: told }]);
    // once: a second picture is not told again
    await f.turn(s.id, 'And this?', [await f.attach(s.id, 'other.png', PNG)]);
    expect(f.notes(s.id)).toHaveLength(1);
    expect(f.saved(s.id).context.noPictures).toBe(STANDIN_MODEL);
    expect(f.saved(s.id).messages.some((m: any) => m.images)).toBe(false);
    expect(f.standin.refused).toEqual([]);
  }, 60_000);

  it('a model listed with text input only: the path only, said in those words; a conversation with no picture asks nothing more of the server', async () => {
    const f = await fixture({ strict: true });
    const plain = f.create();
    await f.turn(plain.id, 'Hello.');
    expect(f.standin.requests.map(r => r.path)).toEqual(['/v1/models', '/v1/chat/completions']);
    expect(f.notes(plain.id)).toEqual([]);
    expect(f.managed.get(plain.id).effective?.runtime.pictures).toBeUndefined();
    const s = f.create();
    await f.turn(s.id, 'What is this?', [await f.attach(s.id, 'shot.png', PNG)]);
    expect(typeof f.lastUser(f.chats().at(-1)!.body).content).toBe('string');
    expect(f.notes(s.id)[0]!.words).toMatch(new RegExp(`^${STANDIN_MODEL} cannot see pictures: Strata at 127\\.0\\.0\\.1:\\d+ lists it with text input only\\. shot\\.png reached it as a path`));
    expect(f.managed.get(s.id).effective?.runtime.pictures).toBe('paths only (the model does not take pictures)');
  }, 60_000);

  it('a picture larger than the bound is not sent as a picture, and the conversation says so with the bound; a smaller one beside it is', async () => {
    const f = await fixture({ strict: true, inputModalities: ['text', 'image'] });
    const s = f.create();
    const big = await f.attach(s.id, 'huge.png', png(64, 64, PICTURE_BYTES + 1000)), small = await f.attach(s.id, 'small.png', PNG);
    const done = await f.turn(s.id, 'Both, please.', [big, small]);
    expect(done.session.execution).toBe('finished');
    const user = f.lastUser(f.chats().at(-1)!.body);
    expect(user.content.filter((p: any) => p.type === 'image_url')).toHaveLength(1);
    expect(user.content[0].text).toContain('huge.png');
    const [note] = f.notes(s.id);
    expect(note).toMatchObject({ seen: ['small.png'], notSeen: ['huge.png'] });
    expect(note!.words).toMatch(/^Seen as a picture by .+: small\.png\. huge\.png \(\d+\.\d MB\) is larger than the 4\.8 MB Lattice Aspect sends to a model as a picture, so it reached the model as its path only\. Lattice Aspect cannot make a picture smaller; attach a smaller copy for the model to see it\.$/);
  }, 60_000);

  it('a picture that does not fit the window is refused before anything is sent, with its share counted apart', async () => {
    // 6,144 tokens: a fifth kept for the reply; the instructions, the tools and a 2,880-token allowance do not fit beside it
    const f = await fixture({ strict: true, inputModalities: ['text', 'image'], context: 4_096 });
    const s = f.create();
    const done = await f.turn(s.id, 'Look.', [await f.attach(s.id, 'shot.png', PNG)]);
    expect(done.session.execution).toBe('failed');
    expect(f.chats()).toEqual([]);
    expect(done.session.error).toMatch(/^This message does not fit the model's window: it needs about [\d,]+ tokens \(2,880 of them for its picture, by Lattice Aspect's own allowance before the server has reported a count\) beside/);
    expect(done.session.error).toMatch(/Nothing was sent\./);
  }, 60_000);

  it('a server that counts the picture higher than the allowance and refuses: the count is taken from its refusal, the request fitted again, and when it still cannot fit the turn says so plainly', async () => {
    // the stand-in counts the picture at 11,500 tokens against its 12,000-token window; Lattice Aspect's allowance is 2,880
    const f = await fixture({ strict: true, inputModalities: ['text', 'image'], context: 12_000, imageTokens: 11_500 });
    const s = f.create();
    const done = await f.turn(s.id, 'Look.', [await f.attach(s.id, 'shot.png', PNG)]);
    expect(f.standin.refused).toHaveLength(1);
    expect(done.session.execution).toBe('failed');
    expect(done.session.error).toMatch(/refused the conversation as longer than the model's window .+Lattice Aspect's count of the pictures had run low, so it counts each at \d+ % of its own allowance for this conversation now .+; even so, the conversation no longer fits the model's window/);
    expect(f.saved(s.id).context.pictureScale).toMatchObject({ source: 'refusal' });
    expect(f.saved(s.id).context.pictureScale.scale).toBeGreaterThan(3);
  }, 60_000);

  it('a server that counts the picture higher than the allowance but within its window: no refusal, and its usage report teaches the scale', async () => {
    const g = await fixture({ strict: true, inputModalities: ['text', 'image'], context: 24_000, imageTokens: 9_000 });
    const t = g.create();
    // the allowance (2,880) under-counts 9,000 but the request still fits the server's window: no refusal, the usage teaches it
    const ok = await g.turn(t.id, 'Look.', [await g.attach(t.id, 'shot.png', PNG)]);
    expect(ok.session.execution).toBe('finished');
    expect(g.standin.refused).toEqual([]);
    expect(g.saved(t.id).context.pictureScale.scale).toBeCloseTo(9_000 / 2_880, 1);
  }, 60_000);
});
