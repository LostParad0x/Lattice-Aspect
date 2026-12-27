import { describe, expect, it, vi } from 'vitest';
import { TALK_MAX_FRAME_SAMPLES } from '../../shared/voice-talk.js';
import { CUE_FORMS, FALLBACK_DELIVERY, MAX_CUE, MAX_HEAD, REDACTED_WORD, audioTag, createDeliveryParser, engineText, inlineCue } from '../voice/talk/delivery.js';
import { ACK_DELIVERY, ACK_LINES, ACK_QUIET_MS, HOLD_LEAD_MS, Mouth, PLAYBACK_TAIL_MS, WARM_TEXT, trimSilence, type MouthOutput } from '../voice/talk/mouth.js';
import { FIRST_PIECE_MIN_WORDS, GROUP_CHARS, GROUP_SENTENCES, MIN_PIECE_WORDS, createSplitter, type PieceKind } from '../voice/talk/splitter.js';
import { GUARD_SILENCE_MS, SpeechGuard } from '../voice/talk/speech/guard.js';
import type { SpeechChunk, SpeechEngine, SpeechRequest, SpeechResult } from '../voice/talk/types.js';

/**
 * Voice talk's mouth (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package E): the delivery line taken off however the
 * stream splits it, the cues in each kind of engine's form, the splitter's rules, and the mouth speaking a reply in order
 * through a scripted engine: sample rates kept, one piece at a time, a cut that leaves nothing behind, the
 * acknowledgement clip only when the brain goes to a tool first, the warm-up, and an engine error on one piece. No
 * engine, process or network: the engine is a script and the clock is the test's.
 */

const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

/** PCM whose every sample is `value`, `samples` long. */
const pcmOf = (value: number, samples: number) => { const b = Buffer.alloc(samples * 2); for (let i = 0; i < samples; i++) b.writeInt16LE(value, i * 2); return b; };

interface Call { req: SpeechRequest; chunk: SpeechChunk; signal: AbortSignal; resolve: (r: SpeechResult) => void; reject: (e: Error) => void }

/**
 * A scripted engine. With a script, each request streams its chunks (one per tick, stopping when aborted) and resolves;
 * a script entry may throw instead. Without one, each request waits for the test to drive it through `calls`.
 */
class ScriptEngine implements SpeechEngine {
  readonly id = 'speechcpp' as const;
  requests: SpeechRequest[] = [];
  calls: Call[] = [];
  active = 0;
  maxActive = 0;
  constructor(readonly cues: SpeechEngine['cues'], private readonly script?: (req: SpeechRequest, n: number) => { chunks: Buffer[]; rate: number } | Error) {}
  async health() { return null; }
  async voices() { return []; }
  speak(req: SpeechRequest, chunk: SpeechChunk, signal: AbortSignal): Promise<SpeechResult> {
    const n = this.requests.push(req) - 1;
    this.active++; this.maxActive = Math.max(this.maxActive, this.active);
    const done = <T>(p: Promise<T>) => p.finally(() => { this.active--; });
    if (!this.script) return done(new Promise((resolve, reject) => { this.calls.push({ req, chunk, signal, resolve, reject }); }));
    const plan = this.script(req, n);
    return done((async () => {
      await settle();
      if (plan instanceof Error) throw plan;
      let samples = 0;
      for (const c of plan.chunks) {
        if (signal.aborted) return { samples, rate: plan.rate, aborted: true };
        chunk(c, plan.rate); samples += c.length / 2;
        await new Promise((r) => setImmediate(r));
      }
      return { samples, rate: plan.rate, aborted: signal.aborted };
    })());
  }
}

interface Heard { seq: number; rate: number; value: number; samples: number }

function recorder() {
  const audio: Heard[] = [], deliveries: Array<{ id: string; text: string; source: string; applied: boolean }> = [], errors: string[] = [], speaking: boolean[] = [];
  const out: MouthOutput = {
    audio: (pcm, rate, seq) => { audio.push({ seq, rate, value: pcm.length >= 2 ? pcm.readInt16LE(0) : NaN, samples: pcm.length / 2 }); },
    delivery: (id, d, applied) => { deliveries.push({ id, text: d.text, source: d.source, applied }); },
    error: (m) => { errors.push(m); },
    speaking: (s) => { speaking.push(s); },
  };
  return { out, audio, deliveries, errors, speaking };
}

/** Feeds a whole reply through, delta by delta, and returns what may be shown. */
function feed(reply: { text(d: string): string; end(): string }, deltas: string[]) { let shown = ''; for (const d of deltas) shown += reply.text(d); return shown + reply.end(); }

// ---------------------------------------------------------------- the delivery line

function parseAll(deltas: string[]) {
  const p = createDeliveryParser();
  let shown = '';
  for (const d of deltas) shown += p.push(d);
  shown += p.flush();
  return { shown, result: p.result! };
}

describe('the delivery line', () => {
  const reply = '[delivery: amused and warm, light laugh in the voice]\nOkay, so the build passed. Nice.';

  it('is taken off whole, and its words reported', () => {
    const { shown, result } = parseAll([reply]);
    expect(shown).toBe('Okay, so the build passed. Nice.');
    expect(result).toEqual({ text: 'amused and warm, light laugh in the voice', source: 'brain', raw: '[delivery: amused and warm, light laugh in the voice]' });
  });

  it('comes off the same however the deltas split it (every two-cut split, and one character at a time)', () => {
    const want = parseAll([reply]);
    for (let i = 0; i <= reply.length; i++) {
      for (let j = i; j <= reply.length; j += 3) {
        const got = parseAll([reply.slice(0, i), reply.slice(i, j), reply.slice(j)]);
        expect([i, j, got.shown]).toEqual([i, j, want.shown]);
        expect(got.result).toEqual(want.result);
      }
    }
    expect(parseAll([...reply])).toEqual(want);
  });

  it('comes off when it is glued to the first word, and spaces around it are not released', () => {
    expect(parseAll(['[delivery: dry]Okay, ', 'fine.']).shown).toBe('Okay, fine.');
    expect(parseAll(['  \n [deliv', 'ery – brisk]', '  \n', '  Done.']).shown).toBe('Done.');
    expect(parseAll(['[delivery: brisk]']).shown).toBe('');
  });

  it('nothing is released while the bracket is open', () => {
    const p = createDeliveryParser();
    expect(p.push('[delivery: calm')).toBe('');
    expect(p.decided).toBe(false);
    expect(p.push(', even] Hello')).toBe('Hello');
    expect(p.result?.text).toBe('calm, even');
  });

  it('falls back when it is missing: the reply passes through untouched', () => {
    expect(parseAll(['Hello ', 'there.'])).toEqual({ shown: 'Hello there.', result: { text: FALLBACK_DELIVERY, source: 'missing', raw: null } });
    expect(parseAll([]).result).toEqual({ text: FALLBACK_DELIVERY, source: 'missing', raw: null });
    expect(parseAll(['   ']).result.source).toBe('missing');
  });

  it('falls back when it is malformed: another bracket, an empty one, or one left open', () => {
    expect(parseAll(['[laughs] Hello.'])).toEqual({ shown: 'Hello.', result: { text: FALLBACK_DELIVERY, source: 'malformed', raw: '[laughs]' } });
    expect(parseAll(['[delivery: ] Hi.']).result).toMatchObject({ text: FALLBACK_DELIVERY, source: 'malformed' });
    // open at the end of the reply, with no line break: the bracket and its label come off
    expect(parseAll(['[delivery: warm Hello there.'])).toEqual({ shown: 'warm Hello there.', result: { text: FALLBACK_DELIVERY, source: 'malformed', raw: '[delivery:' } });
    // open past MAX_HEAD with a line break: the first line comes off as the bracket line, the rest is released at once
    const body = 'The reply itself goes on. '.repeat(10);
    const long = `[delivery: calm and\n${body}`;
    expect(long.length).toBeGreaterThan(MAX_HEAD);
    const p = createDeliveryParser();
    expect(p.push(long.slice(0, 100))).toBe('');
    expect(p.push(long.slice(100))).toBe(body);
    expect(p.result).toEqual({ text: FALLBACK_DELIVERY, source: 'malformed', raw: '[delivery: calm and' });
  });
});

// ---------------------------------------------------------------- cues per engine

describe('cues per engine', () => {
  const delivery = 'Amused and warm, light laugh in the voice.';

  it('inline: the delivery as a bracket cue before each piece, the brain\'s cues as [laughs] and [sighs]', () => {
    expect(engineText('Ha (laugh), that works.', delivery, 'inline')).toBe('[amused and warm, light laugh in the voice] Ha [laughs], that works.');
    expect(engineText('Well (sighs) fine. (Chuckles)', delivery, 'inline')).toBe('[amused and warm, light laugh in the voice] Well [sighs] fine. [laughs]');
    expect(engineText('It (the build) passed.', delivery, 'inline')).toBe('[amused and warm, light laugh in the voice] It (the build) passed.');
  });

  it('inline: a long delivery is cut at a comma within MAX_CUE characters', () => {
    const long = 'Quietly thrilled and a little breathless, as if sharing a secret with an old friend across a crowded room, then calm';
    expect(long.length).toBeGreaterThan(MAX_CUE);
    expect(inlineCue(long)).toBe('quietly thrilled and a little breathless');
  });

  it('tags: a short audio tag from the delivery\'s first clause, and the same cue tags', () => {
    expect(audioTag(delivery)).toBe('amused and warm');
    expect(audioTag('Very quiet and slow and sad')).toBe('very quiet and');
    expect(engineText('Ha (laugh), that works.', delivery, 'tags')).toBe('[amused and warm] Ha [laughs], that works.');
  });

  it('none: the cues are dropped from the spoken text, and a piece of cues alone says nothing', () => {
    expect(engineText('Ha (laugh), that works.', delivery, 'none')).toBe('Ha, that works.');
    expect(engineText('Well [sighs] fine.', delivery, 'none')).toBe('Well fine.');
    expect(engineText('(laughs)', delivery, 'none')).toBe('');
  });

  it('2026-11-20: both plain styles leave out every bracket and say a redaction marker as a word; inline and tags are unchanged', () => {
    const text = 'Done [laughs softly], see note [1]. The key was [redacted api key] and [redacted].';
    expect(engineText(text, delivery, 'none')).toBe('Done, see note. The key was redacted and redacted.');
    expect(engineText(text, delivery, 'instructions')).toBe('Done, see note. The key was redacted and redacted.');
    expect(engineText('[1]', delivery, 'none')).toBe('');
    expect(engineText('Here: [redacted private key]', delivery, 'none')).toBe(`Here: ${REDACTED_WORD}`);
    expect(engineText(text, delivery, 'inline')).toBe('[amused and warm, light laugh in the voice] Done [laughs softly], see note [1]. The key was [redacted api key] and [redacted].');
    expect(engineText(text, delivery, 'tags')).toBe('[amused and warm] Done [laughs softly], see note [1]. The key was [redacted api key] and [redacted].');
  });

  it('2026-11-20: acting cues off on Drama 3 (the mouth sends it plain): no bracket of any kind reaches the engine', async () => {
    const engine = new ScriptEngine('inline', () => ({ rate: 24_000, chunks: [pcmOf(500, 240)] }));
    const mouth = new Mouth({ engine, voice: 'v', out: recorder().out, cues: false });
    const r = mouth.reply('ln_1');
    feed(r, ['[delivery: warm] See note [1] (laugh) and [laughs softly] the key [redacted token].']);
    await r.done;
    expect(engine.requests.map((x) => x.text)).toEqual(['See note and the key redacted.']);
    mouth.close();
  });

  it('is one table with a form for each kind', () => {
    expect(Object.keys(CUE_FORMS).sort()).toEqual(['inline', 'instructions', 'none', 'tags']);
  });
});

// ---------------------------------------------------------------- the splitter

function split(deltas: string[], early = true) {
  const pieces: Array<[string, PieceKind]> = [];
  const s = createSplitter({ early, onPiece: (t, k) => pieces.push([t, k]) });
  const after: number[] = [];
  for (const d of deltas) { s.push(d); after.push(pieces.length); }
  s.flush();
  return { pieces, after };
}

describe('the splitter', () => {
  it('ends the first piece at the first comma once it has at least four words', () => {
    expect(FIRST_PIECE_MIN_WORDS).toBe(4);
    expect(split(['Okay so here it is, the build passed and the tests too. Done.']).pieces).toEqual([
      ['Okay so here it is,', 'first-clause'], ['the build passed and the tests too.', 'sentence'], ['Done.', 'sentence'],
    ]);
  });

  it('a comma before four words waits for the sentence end; a short whole sentence is still cut', () => {
    expect(split(['Sure, I can do that. Then, more, later.']).pieces).toEqual([['Sure, I can do that.', 'first-sentence'], ['Then, more, later.', 'sentence']]);
    expect(split(['Yes. And after that, the rest.']).pieces).toEqual([['Yes.', 'first-sentence'], ['And after that, the rest.', 'sentence']]);
  });

  it('later pieces are whole sentences, and with early off the first is too', () => {
    expect(split(['Okay so here it is, the build passed.'], false).pieces).toEqual([['Okay so here it is, the build passed.', 'first-sentence']]);
  });

  it('a sentence end that closes a delta is cut at once, but not after a digit', () => {
    const a = split(['The build', ' passed.', ' Two tests', ' failed?']);
    expect(a.after).toEqual([0, 1, 1, 2]);
    const b = split(['It costs 3.', '5 dollars now.']);
    expect(b.after).toEqual([0, 1]);
    expect(b.pieces[0]).toEqual(['It costs 3.5 dollars now.', 'first-sentence']);
  });

  it('flush releases what is left, without markdown marks', () => {
    expect(split(['**Done** and `dusted`']).pieces).toEqual([['Done and dusted', 'whole']]);
    expect(split(['One. Two without an end']).pieces).toEqual([['One.', 'first-sentence'], ['Two without an end', 'rest']]);
  });
});

// ---------------------------------------------------------------- longer pieces (2026-11-18)

function splitLonger(deltas: string[]) {
  const pieces: Array<[string, PieceKind]> = [];
  const s = createSplitter({ group: true, onPiece: (t, k) => pieces.push([t, k]) });
  const after: number[] = [];
  for (const d of deltas) { s.push(d); after.push(pieces.length); }
  s.flush();
  return { pieces, after };
}

describe('the splitter, longer pieces', () => {
  it('cuts the first piece exactly as before, then holds whole sentences and lets go of GROUP_SENTENCES together', () => {
    expect(GROUP_SENTENCES).toBe(3);
    const a = splitLonger(['Okay so here it is, the build passed.', ' Two tests failed.', ' Want me to tell the team?', ' One more thing.']);
    expect(a.pieces).toEqual([
      ['Okay so here it is,', 'first-clause'], ['the build passed. Two tests failed. Want me to tell the team?', 'group'], ['One more thing.', 'rest'],
    ]);
    // the first piece goes at once, as sentence by sentence; the held ones only when the third arrives (sentence by
    // sentence would have let "the build passed." go with the first delta too)
    expect(a.after).toEqual([1, 1, 2, 2]);
    expect(split(['Okay so here it is, the build passed.']).after).toEqual([2]);
  });

  it('lets go once the held sentences reach GROUP_CHARS, and a sentence longer than that is a piece by itself', () => {
    const long = `${'word '.repeat(Math.ceil(GROUP_CHARS / 5) + 1).trim()}.`;
    expect(long.length).toBeGreaterThan(GROUP_CHARS);
    expect(splitLonger([`Yes. ${long} After.`]).pieces).toEqual([['Yes.', 'first-sentence'], [long, 'group'], ['After.', 'rest']]);
  });

  it('release() lets go of what is held at once; flush() joins what is held with the unfinished rest', () => {
    const pieces: Array<[string, PieceKind]> = [];
    const s = createSplitter({ group: true, onPiece: (t, k) => pieces.push([t, k]) });
    s.push('Sure. One here. ');
    expect(pieces).toEqual([['Sure.', 'first-sentence']]);
    expect(s.held).toBe(true);
    s.release();
    expect(pieces.at(-1)).toEqual(['One here.', 'group']);
    expect(s.held).toBe(false);
    s.release(); // nothing held: nothing
    s.push('Two here. And the end');
    s.flush();
    expect(pieces.slice(2)).toEqual([['Two here. And the end', 'rest']]);
    expect(s.pieces).toBe(3);
  });

  it('without it nothing is ever held', () => {
    const s = createSplitter({ onPiece: () => undefined });
    s.push('Sure. One here. Two here. ');
    expect(s.held).toBe(false);
  });
});

// ---------------------------------------------------------------- the mouth

/** A script that gives each piece `chunks` chunks of `samples` samples, valued (request number + 1) * 100 + chunk. */
const steady = (rate: (req: SpeechRequest) => number, chunks = 2, samples = 240) => (req: SpeechRequest, n: number) => ({ rate: rate(req), chunks: Array.from({ length: chunks }, (_, i) => pcmOf((n + 1) * 100 + i, samples)) });

describe('the mouth', () => {
  it('speaks the pieces in order, one at a time, each chunk with its own sample rate and the next sequence number', async () => {
    const engine = new ScriptEngine('inline', steady((req) => (req.text.includes('Second') ? 44_100 : 24_000)));
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'warm-woman', seed: 42, out: rec.out });
    const reply = mouth.reply('ln_1');
    const shown = feed(reply, ['[delivery: calm', ' and even]', ' First of all.', ' Second thing here. Third', ' one.']);
    expect(shown).toBe('First of all. Second thing here. Third one.');
    const result = await reply.done;
    expect(result).toMatchObject({ replyId: 'ln_1', text: shown, cut: false, errors: [], delivery: { text: 'calm and even', source: 'brain' } });
    expect(engine.requests.map((r) => r.text)).toEqual(['[calm and even] First of all.', '[calm and even] Second thing here.', '[calm and even] Third one.']);
    expect(engine.requests.every((r) => r.voice === 'warm-woman' && r.seed === 42 && r.delivery === undefined)).toBe(true);
    expect(engine.maxActive).toBe(1);
    expect(rec.audio.map((a) => [a.seq, a.rate, a.value])).toEqual([
      [0, 24_000, 100], [1, 24_000, 101], [2, 44_100, 200], [3, 44_100, 201], [4, 24_000, 300], [5, 24_000, 301],
    ]);
    expect(rec.deliveries).toEqual([{ id: 'ln_1', text: 'calm and even', source: 'brain', applied: true }]);
    expect(rec.errors).toEqual([]);
    mouth.close();
  });

  it('never speaks or shows the delivery line, and reports the fallback when there is none', async () => {
    const engine = new ScriptEngine('none', steady(() => 24_000, 1));
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out });
    const a = mouth.reply('ln_a');
    expect(feed(a, ['[delivery: whisper', 'ing] Hi (laugh) there.'])).toBe('Hi (laugh) there.');
    await a.done;
    const b = mouth.reply('ln_b');
    feed(b, ['No line at all.']);
    await b.done;
    expect(engine.requests.map((r) => r.text)).toEqual(['Hi there.', 'No line at all.']);
    expect(engine.requests.some((r) => /delivery|whisper/i.test(r.text))).toBe(false);
    expect(rec.deliveries).toEqual([
      { id: 'ln_a', text: 'whispering', source: 'brain', applied: false },
      { id: 'ln_b', text: FALLBACK_DELIVERY, source: 'missing', applied: false },
    ]);
    mouth.close();
  });

  it('splits a long chunk into frames of at most TALK_MAX_FRAME_SAMPLES and keeps a sample split across two chunks whole', async () => {
    const big = pcmOf(7, TALK_MAX_FRAME_SAMPLES + 10);
    const odd = Buffer.concat([pcmOf(9, 3), Buffer.from([0x34])]); // three samples and the first byte of a fourth
    const engine = new ScriptEngine('none', (_req, n) => (n === 0 ? { rate: 48_000, chunks: [big] } : { rate: 24_000, chunks: [odd, Buffer.from([0x12]), pcmOf(9, 1)] }));
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out });
    const r = mouth.reply('ln_1');
    feed(r, ['Big one here. Small one.']);
    await r.done;
    expect(rec.audio.map((a) => a.samples)).toEqual([TALK_MAX_FRAME_SAMPLES, 10, 3, 1, 1]);
    expect(rec.audio[3]!.value).toBe(0x1234);
    mouth.close();
  });

  it('makes the next piece while the page plays the last, and corrects the playback estimate with the page\'s played messages', async () => {
    let clock = 0;
    const engine = new ScriptEngine('none');
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out, now: () => clock });
    const r = mouth.reply('ln_1');
    feed(r, ['One here. Two here.']);
    await settle();
    expect(engine.calls.length).toBe(1);
    engine.calls[0]!.chunk(pcmOf(1, 24_000), 24_000); // one second of audio
    engine.calls[0]!.resolve({ samples: 24_000, rate: 24_000, aborted: false });
    await settle();
    // the second piece is being made while the first second plays
    expect(engine.calls.length).toBe(2);
    engine.calls[1]!.chunk(pcmOf(2, 24_000), 24_000);
    engine.calls[1]!.resolve({ samples: 24_000, rate: 24_000, aborted: false });
    await r.done;
    await settle();
    expect(mouth.speaking).toBe(true); // two seconds sent at time 0: estimated to play until 2000 ms
    clock = 1_900;
    expect(mouth.speaking).toBe(true);
    clock = 2_000 + PLAYBACK_TAIL_MS + 1;
    expect(mouth.speaking).toBe(false);
    // the page is slower than the estimate: at 2300 ms it has played only the first frame, so a second is still to come
    clock = 2_300;
    mouth.played({ seq: 0, drained: false });
    expect(mouth.speaking).toBe(true);
    clock = 3_300 + PLAYBACK_TAIL_MS + 1;
    expect(mouth.speaking).toBe(false);
    // and it says it has drained early: the estimate ends now
    clock = 3_000;
    mouth.played({ seq: 1, drained: true });
    clock = 3_000 + PLAYBACK_TAIL_MS + 1;
    expect(mouth.speaking).toBe(false);
    expect(rec.speaking[0]).toBe(true);
    mouth.close();
  });

  it('a reply counts as played only when the page reports its last frame played, never by the estimate; a cut or no audio never does', async () => {
    let clock = 0;
    const engine = new ScriptEngine('none', steady(() => 24_000));
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out, now: () => clock });
    let a: boolean | undefined;
    const r = mouth.reply('ln_q');
    void r.played.then((p) => { a = p; });
    feed(r, ['Create the task? Say yes to confirm.']);
    await r.done;
    await settle();
    const last = rec.audio.at(-1)!.seq;
    // long after the estimate says it has played, the page has not said so: still unknown
    clock = 60_000;
    expect(mouth.speaking).toBe(false);
    await settle();
    expect(a).toBeUndefined();
    mouth.played({ seq: last - 1, drained: false });
    await settle();
    expect(a).toBeUndefined();
    mouth.played({ seq: last, drained: true });
    await settle();
    expect(a).toBe(true);
    // handed out, not yet played on the page, then cut: never played, even when later frames are reported played
    let b: boolean | undefined;
    const s = mouth.reply('ln_s');
    void s.played.then((p) => { b = p; });
    feed(s, ['Another question here?']);
    await s.done;
    await settle();
    mouth.cut('barge-in');
    await settle();
    expect(b).toBe(false);
    const t = mouth.reply('ln_t');
    let c: boolean | undefined;
    void t.played.then((p) => { c = p; });
    feed(t, ['Something after it.']);
    await t.done;
    await settle();
    mouth.played({ seq: rec.audio.at(-1)!.seq, drained: true });
    await settle();
    expect(b).toBe(false);
    expect(c).toBe(true);
    // a reply that gave no audio was never played; one made after close neither
    const silent = new Mouth({ engine: new ScriptEngine('none', () => ({ rate: 24_000, chunks: [] })), voice: 'v', out: recorder().out });
    const n = silent.reply('ln_n');
    feed(n, ['Nothing comes out.']);
    expect(await n.played).toBe(false);
    silent.close();
    expect(await silent.reply('ln_late').played).toBe(false);
    mouth.close();
  });

  it('cuts off at once: the engine\'s piece aborted, the queue dropped, nothing handed out afterwards, what was heard said', async () => {
    let clock = 0;
    const engine = new ScriptEngine('inline');
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out, now: () => clock });
    const r = mouth.reply('ln_1');
    r.text('[delivery: warm] The first piece is here. The second piece');
    r.text(' is here. The third piece is queued. And a fourth');
    await settle();
    engine.calls[0]!.chunk(pcmOf(1, 24_000), 24_000); // the first piece: one second
    engine.calls[0]!.resolve({ samples: 24_000, rate: 24_000, aborted: false });
    await settle();
    const second = engine.calls[1]!;
    second.chunk(pcmOf(2, 12_000), 24_000); // half a second of the second piece, which plays from 1000 ms
    expect(rec.audio.map((a) => a.seq)).toEqual([0, 1]);
    clock = 1_000;
    mouth.played({ seq: 0, drained: false });
    clock = 1_200; // the owner starts speaking 200 ms into the second piece
    const cut = mouth.cut('barge-in');
    expect(second.signal.aborted).toBe(true);
    expect(cut.reason).toBe('barge-in');
    expect(cut.fromSeq).toBe(1);
    expect(cut.replies).toHaveLength(1);
    expect(cut.replies[0]!.replyId).toBe('ln_1');
    expect(cut.replies[0]!.heardText).toBe('The first piece is here. The second piece is here.');
    expect(cut.replies[0]!.heardMs).toBe(1_200);
    expect(cut.replies[0]!.unsaidText).toBe('The third piece is queued.');
    // a chunk the engine sends after the cut, and the rest of the brain's stream, are dropped
    second.chunk(pcmOf(2, 12_000), 24_000);
    second.resolve({ samples: 24_000, rate: 24_000, aborted: true });
    expect(r.text(' piece. More words.')).toBe('');
    expect(r.end()).toBe('');
    r.tool('get_overview');
    await settle();
    expect(rec.audio.map((a) => a.seq)).toEqual([0, 1]);
    expect(engine.calls.length).toBe(2);
    expect(await r.done).toMatchObject({ replyId: 'ln_1', cut: true });
    expect(r.cut).toBe(true);
    expect(mouth.speaking).toBe(false);
    // the next reply speaks normally, its frames numbered on
    const next = mouth.reply('ln_2');
    feed(next, ['Okay, listening.']);
    await settle();
    engine.calls[2]!.chunk(pcmOf(3, 240), 24_000);
    engine.calls[2]!.resolve({ samples: 240, rate: 24_000, aborted: false });
    expect((await next.done).cut).toBe(false);
    expect(rec.audio.map((a) => [a.seq, a.value])).toEqual([[0, 1], [1, 2], [2, 3]]);
    mouth.close();
  });

  it('a cut while the engine ignores its abort still moves on at once', async () => {
    const engine = new ScriptEngine('none');
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out });
    const r = mouth.reply('ln_1');
    feed(r, ['Never answered.']);
    await settle();
    mouth.cut('interrupted');
    expect((await r.done).cut).toBe(true);
    const next = mouth.reply('ln_2');
    feed(next, ['Next one.']);
    await settle();
    expect(engine.calls.map((c) => c.req.text)).toEqual(['Never answered.', 'Next one.']);
    engine.calls[0]!.chunk(pcmOf(1, 240), 24_000); // the stuck request finally talks: dropped
    engine.calls[0]!.reject(new Error('late failure'));
    engine.calls[1]!.chunk(pcmOf(2, 240), 24_000);
    engine.calls[1]!.resolve({ samples: 240, rate: 24_000, aborted: false });
    await next.done;
    await settle();
    expect(rec.audio.map((a) => a.value)).toEqual([2]);
    expect(rec.errors).toEqual([]);
    mouth.close();
  });

  it('reports an engine error on one piece and still speaks the next', async () => {
    const engine = new ScriptEngine('none', (req, n) => (req.text.startsWith('Broken') ? new Error('speech server answered 500') : { rate: 24_000, chunks: [pcmOf((n + 1) * 100, 240)] }));
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out });
    const r = mouth.reply('ln_1');
    feed(r, ['First one fine. Broken piece now. Third one fine.']);
    const result = await r.done;
    expect(engine.requests.map((x) => x.text)).toEqual(['First one fine.', 'Broken piece now.', 'Third one fine.']);
    expect(rec.audio.map((a) => a.value)).toEqual([100, 300]);
    expect(rec.errors).toEqual(['The voice could not say "Broken piece now.": speech server answered 500']);
    expect(result).toMatchObject({ cut: false, errors: ['speech server answered 500'] });
    mouth.close();
  });

  it('2026-11-20: a piece the misfire guard leaves out is reported as one the voice could not say, as an engine error is, and the next is still spoken', async () => {
    // near-silence for the misfiring piece on both attempts, so the real guard gives it up (`skipped`)
    const inner = new ScriptEngine('none', (req, n) => (req.text.startsWith('Misfired') ? { rate: 24_000, chunks: [pcmOf(0, 24_000 * 2)] } : { rate: 24_000, chunks: [pcmOf((n + 1) * 100 + 1000, 240)] }));
    const told: Array<{ retrying: boolean }> = [];
    const rec = recorder();
    const mouth = new Mouth({ engine: new SpeechGuard(inner, { onMisfire: (m) => told.push({ retrying: m.retrying }) }), voice: 'v', out: rec.out });
    const r = mouth.reply('ln_1');
    feed(r, ['First one fine. Misfired piece now. Third one fine.']);
    const result = await r.done;
    expect(inner.requests.map((x) => x.text)).toEqual(['First one fine.', 'Misfired piece now.', 'Misfired piece now.', 'Third one fine.']);
    expect(told).toEqual([{ retrying: true }, { retrying: false }]);
    expect(rec.errors).toEqual([`The voice could not say "Misfired piece now.": The piece misfired 2 times (last: no sound in the first ${GUARD_SILENCE_MS} ms) and was left out.`]);
    expect(result.errors).toHaveLength(1);
    expect(rec.audio).toHaveLength(2);
    mouth.close();
  });

  it('makes the acknowledgement clips once, and plays one only when the brain goes to a tool before saying anything', async () => {
    let clock = 0;
    const engine = new ScriptEngine('inline', (req, n) => ({ rate: 44_100, chunks: [Buffer.concat([pcmOf(0, 441 * 5), pcmOf(1000 + n, 4410), pcmOf(0, 441 * 50)])] }));
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'warm-woman', out: rec.out, now: () => clock });
    const made = await mouth.prepare();
    expect(made).toEqual({ made: [...ACK_LINES], failed: [] });
    expect(engine.requests.map((r) => r.text)).toEqual(ACK_LINES.map((l) => engineText(l, ACK_DELIVERY, 'inline')));
    expect(engine.requests[0]!.text).toBe(`[friendly and relaxed, a quick neutral aside at an easy pace] ${ACK_LINES[0]}`);
    expect(await mouth.prepare()).toEqual({ made: [...ACK_LINES], failed: [] }); // once per call
    expect(engine.requests.length).toBe(3);

    // the first event is a tool call with no text: one clip at once, and a warm-up request; a second tool call adds nothing
    const a = mouth.reply('ln_1');
    a.tool('get_overview');
    expect(a.ack).toBe(ACK_LINES[0]);
    expect(rec.audio.map((x) => x.value)).toEqual([0]); // the clip, trimmed to 40 ms before its sound
    a.tool('list_agents');
    expect(rec.audio.length).toBe(1);
    await settle();
    expect(engine.requests.slice(3).map((r) => r.text)).toEqual([engineText(WARM_TEXT, FALLBACK_DELIVERY, 'inline')]);
    expect(rec.audio.length).toBe(1); // nothing of the warm-up is handed out
    feed(a, ['[delivery: calm] Three agents are working.']);
    await a.done;
    clock += 10_000;

    // text first, then a tool: no clip
    const b = mouth.reply('ln_2');
    b.text('[delivery: calm] Let me look.');
    b.tool('get_overview');
    expect(b.ack).toBeNull();
    feed(b, []);
    await b.done;

    // a tool call while the last reply is still playing: no clip
    const c = mouth.reply('ln_3');
    c.tool('get_overview');
    expect(c.ack).toBeNull();
    feed(c, ['Done.']);
    await c.done;
    clock += 10_000;

    // the clips take turns
    const d = mouth.reply('ln_4');
    d.tool('get_overview');
    expect(d.ack).toBe(ACK_LINES[1]);
    mouth.close();
  });

  it('a cut takes the acknowledgement clip with the reply, and the clip is left out of what was heard', async () => {
    let clock = 0;
    const engine = new ScriptEngine('none', () => ({ rate: 24_000, chunks: [pcmOf(500, 2_400)] }));
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out, now: () => clock });
    await mouth.prepare();
    const r = mouth.reply('ln_1');
    r.tool('message_agent');
    expect(r.ack).toBe(ACK_LINES[0]);
    clock = 50;
    const cut = mouth.cut('barge-in');
    expect(cut.replies).toEqual([{ replyId: 'ln_1', heardText: '', heardMs: 50, unsaidText: '' }]);
    expect(cut.fromSeq).toBe(0);
    mouth.close();
  });

  it('a clip the engine cannot make is left out and named', async () => {
    const engine = new ScriptEngine('none', (req) => (req.text === ACK_LINES[1] ? new Error('no voice file') : { rate: 24_000, chunks: [pcmOf(500, 240)] }));
    const mouth = new Mouth({ engine, voice: 'v', out: recorder().out });
    expect(await mouth.prepare()).toEqual({ made: [ACK_LINES[0], ACK_LINES[2]], failed: [{ line: ACK_LINES[1], message: 'no voice file' }] });
    mouth.close();
  });

  it('warms the engine only when idle, and a piece stops the warm-up before it is spoken', async () => {
    const engine = new ScriptEngine('none');
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out });
    mouth.warm();
    mouth.warm(); // one at a time
    expect(engine.calls.map((c) => c.req.text)).toEqual([WARM_TEXT]);
    const warmCall = engine.calls[0]!;
    const r = mouth.reply('ln_1');
    feed(r, ['Hello there.']);
    await settle();
    expect(warmCall.signal.aborted).toBe(true);
    warmCall.chunk(pcmOf(9, 240), 24_000); // the warm-up's chunk is never handed out
    warmCall.resolve({ samples: 0, rate: 24_000, aborted: true });
    await settle();
    expect(engine.calls.map((c) => c.req.text)).toEqual([WARM_TEXT, 'Hello there.']);
    engine.calls[1]!.chunk(pcmOf(1, 240), 24_000);
    engine.calls[1]!.resolve({ samples: 240, rate: 24_000, aborted: false });
    await r.done;
    expect(rec.audio.map((a) => a.value)).toEqual([1]);
    mouth.close();
  });

  it('after close nothing is spoken or handed out', async () => {
    const engine = new ScriptEngine('none', steady(() => 24_000));
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out });
    mouth.close();
    const r = mouth.reply('ln_1');
    expect(feed(r, ['Hello there.'])).toBe('');
    expect((await r.done).cut).toBe(true);
    mouth.warm();
    await settle();
    expect(engine.requests).toEqual([]);
    expect(rec.audio).toEqual([]);
  });

  it('trims an acknowledgement clip to its speech', () => {
    const rate = 1_000; // 40 ms pad = 40 samples, ACK_QUIET_MS (400 ms) of quiet = 400 samples
    expect(ACK_QUIET_MS).toBe(400);
    const pcm = Buffer.concat([pcmOf(0, 100), pcmOf(2_000, 50), pcmOf(0, 500), pcmOf(2_000, 5)]);
    const out = trimSilence(pcm, rate);
    expect(out.length / 2).toBe(40 + 50 + 40);
    // a pause inside a whole-sentence clip (300 ms, under the quiet that ends it) is kept with the words after it
    expect(trimSilence(Buffer.concat([pcmOf(0, 100), pcmOf(2_000, 50), pcmOf(0, 300), pcmOf(2_000, 50), pcmOf(0, 600)]), rate).length / 2).toBe(40 + 50 + 300 + 50 + 40);
    expect(trimSilence(pcmOf(0, 10), rate).length).toBe(20);
  });
});

// ---------------------------------------------------------------- delivery settings (2026-11-18)

describe('the mouth with speech.cpp\'s delivery settings', () => {
  it('acting cues off: no cue of any kind reaches the engine, clips and warm-up included, and only a line the brain wrote is shown', async () => {
    const engine = new ScriptEngine('inline', steady(() => 24_000, 1));
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out, cues: false });
    expect(mouth.applied).toBe(false);
    await mouth.prepare();
    const a = mouth.reply('ln_a');
    expect(feed(a, ['Ha (laugh), that works.'])).toBe('Ha (laugh), that works.');
    await a.done;
    const b = mouth.reply('ln_b');
    expect(feed(b, ['[delivery: warm and amused] Sure (sigh) thing.'])).toBe('Sure (sigh) thing.');
    await b.done;
    mouth.warm();
    await settle();
    expect(engine.requests.map((r) => r.text)).toEqual([...ACK_LINES, 'Ha, that works.', 'Sure thing.', WARM_TEXT]);
    expect(engine.requests.some((r) => /[[\]()]/.test(r.text))).toBe(false);
    // the brain was not asked for a line, so the fallback is never shown; one it wrote anyway is, as not applied
    expect(rec.deliveries).toEqual([{ id: 'ln_b', text: 'warm and amused', source: 'brain', applied: false }]);
    mouth.close();
  });

  it('an engine that takes the delivery as an instruction (Qwen3-TTS with How to speak): the text plain, the delivery in the request, shown as applied', async () => {
    expect(engineText('Ha (laugh), that [warmly] works.', 'warm', 'instructions')).toBe('Ha, that works.');
    expect(engineText('[laughs]', 'warm', 'instructions')).toBe('');
    const engine = new ScriptEngine('instructions', steady(() => 24_000, 1));
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'sohee', out: rec.out });
    expect(mouth.applied).toBe(true);
    await mouth.prepare();
    const a = mouth.reply('ln_a');
    feed(a, ['[delivery: warm and pleased] Sure (laugh), it passed.']);
    await a.done;
    expect(engine.requests.map((r) => [r.text, r.delivery, r.voice])).toEqual([
      ...ACK_LINES.map((l) => [l, ACK_DELIVERY, 'sohee']), ['Sure, it passed.', 'warm and pleased', 'sohee'],
    ]);
    expect(rec.deliveries).toEqual([{ id: 'ln_a', text: 'warm and pleased', source: 'brain', applied: true }]);
    // with acting cues off nothing of the delivery is handed over
    const off = new ScriptEngine('instructions', steady(() => 24_000, 1));
    const quiet = new Mouth({ engine: off, voice: 'sohee', out: recorder().out, cues: false });
    const b = quiet.reply('ln_b');
    feed(b, ['[delivery: warm] Sure.']);
    await b.done;
    expect(off.requests.map((r) => [r.text, r.delivery])).toEqual([['Sure.', undefined]]);
    mouth.close();
    quiet.close();
  });

  it('acting cues on (the default) still sends the cue before each piece and reports the fallback, as before', async () => {
    const engine = new ScriptEngine('inline', steady(() => 24_000, 1));
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out, cues: true, pieces: 'sentences' });
    const a = mouth.reply('ln_a');
    feed(a, ['No line. Two here.']);
    await a.done;
    expect(engine.requests.map((r) => r.text)).toEqual([engineText('No line.', FALLBACK_DELIVERY, 'inline'), engineText('Two here.', FALLBACK_DELIVERY, 'inline')]);
    expect(rec.deliveries).toEqual([{ id: 'ln_a', text: FALLBACK_DELIVERY, source: 'missing', applied: true }]);
    mouth.close();
  });

  it('longer pieces: the first piece as before, then up to three sentences in one request, each with the cue', async () => {
    const engine = new ScriptEngine('inline', steady(() => 24_000));
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out, pieces: 'longer' });
    const r = mouth.reply('ln_1');
    const shown = feed(r, ['[delivery: calm] Okay so here it is, the build passed.', ' Two tests failed. Want me to tell the team?', ' One more thing.']);
    expect(shown).toBe('Okay so here it is, the build passed. Two tests failed. Want me to tell the team? One more thing.');
    expect(await r.done).toMatchObject({ cut: false, errors: [] });
    expect(engine.requests.map((x) => x.text)).toEqual(['[calm] Okay so here it is,', '[calm] the build passed. Two tests failed. Want me to tell the team?', '[calm] One more thing.']);
    expect(engine.maxActive).toBe(1);
    mouth.close();
  });

  it('longer pieces: held sentences go when the voice would otherwise run dry, and at once when the brain goes to a tool', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let clock = 0;
      const engine = new ScriptEngine('inline');
      const rec = recorder();
      const mouth = new Mouth({ engine, voice: 'v', out: rec.out, now: () => clock, pieces: 'longer' });
      const r = mouth.reply('ln_1');
      r.text('[delivery: calm] Sure. The build passed. ');
      await settle();
      expect(engine.calls.map((c) => c.req.text)).toEqual(['[calm] Sure.']);
      engine.calls[0]!.chunk(pcmOf(1, 24_000), 24_000); // one second, playing until 1000 ms
      engine.calls[0]!.resolve({ samples: 24_000, rate: 24_000, aborted: false });
      await settle();
      // "The build passed." is held for more while the first second plays
      clock = 1_000 - HOLD_LEAD_MS - 100;
      vi.advanceTimersByTime(clock);
      await settle();
      expect(engine.calls.length).toBe(1);
      // within HOLD_LEAD_MS of the end of playback, with nothing being made: let go
      clock = 1_000 - HOLD_LEAD_MS + 1;
      vi.advanceTimersByTime(101);
      await settle();
      expect(engine.calls.map((c) => c.req.text)).toEqual(['[calm] Sure.', '[calm] The build passed.']);
      // while that is being made the brain writes on, then goes to a tool: what is held goes now, not after the tool
      r.text('Let me check the team. ');
      r.tool('get_overview');
      expect(r.ack).toBeNull();
      engine.calls[1]!.chunk(pcmOf(2, 2_400), 24_000);
      engine.calls[1]!.resolve({ samples: 2_400, rate: 24_000, aborted: false });
      await settle();
      expect(engine.calls.map((c) => c.req.text)[2]).toBe('[calm] Let me check the team.');
      engine.calls[2]!.chunk(pcmOf(3, 2_400), 24_000);
      engine.calls[2]!.resolve({ samples: 2_400, rate: 24_000, aborted: false });
      r.text('All three are idle. ');
      r.end();
      await settle();
      engine.calls[3]!.chunk(pcmOf(4, 240), 24_000);
      engine.calls[3]!.resolve({ samples: 240, rate: 24_000, aborted: false });
      expect(await r.done).toMatchObject({ cut: false });
      expect(engine.calls.map((c) => c.req.text)).toEqual(['[calm] Sure.', '[calm] The build passed.', '[calm] Let me check the team.', '[calm] All three are idle.']);
      mouth.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('longer pieces: a cut counts a piece heard in part as heard, the whole of it, and leaves what is held unsaid', async () => {
    let clock = 0;
    const engine = new ScriptEngine('none');
    const rec = recorder();
    const mouth = new Mouth({ engine, voice: 'v', out: rec.out, now: () => clock, pieces: 'longer' });
    const r = mouth.reply('ln_1');
    r.text('Right. One here. Two here. Three here. Four is held. ');
    await settle();
    engine.calls[0]!.chunk(pcmOf(1, 2_400), 24_000); // "Right.": 100 ms
    engine.calls[0]!.resolve({ samples: 2_400, rate: 24_000, aborted: false });
    await settle();
    expect(engine.calls.map((c) => c.req.text)).toEqual(['Right.', 'One here. Two here. Three here.']);
    engine.calls[1]!.chunk(pcmOf(2, 24_000), 24_000); // the group plays from 100 ms
    clock = 300; // 200 ms into the group
    const cut = mouth.cut('barge-in');
    expect(cut.replies[0]).toMatchObject({ heardText: 'Right. One here. Two here. Three here.', heardMs: 300, unsaidText: 'Four is held.' });
    mouth.close();
  });
});

// ---------------------------------------------------------------- whole thoughts (2026-11-18)

function splitWhole(deltas: string[]) {
  const pieces: Array<[string, PieceKind]> = [];
  const s = createSplitter({ early: false, group: true, minWords: MIN_PIECE_WORDS, onPiece: (t, k) => pieces.push([t, k]) });
  const after: number[] = [];
  for (const d of deltas) { s.push(d); after.push(pieces.length); }
  s.flush();
  return { pieces, after };
}

describe('whole thoughts: no piece under the minimum but the last', () => {
  it('joins a short opening to what follows, cuts no clause, then groups as longer pieces do', () => {
    expect(MIN_PIECE_WORDS).toBe(8);
    const a = splitWhole(['Sure, one sec.', ' The build passed on the second run.', ' Two tests failed. Want me to tell the team? Okay.']);
    expect(a.pieces).toEqual([
      ['Sure, one sec. The build passed on the second run.', 'first-sentence'], ['Two tests failed. Want me to tell the team? Okay.', 'group'],
    ]);
    // nothing goes with the three-word opening alone; the first piece goes once it holds eight words
    expect(a.after).toEqual([0, 1, 2]);
  });

  it('a whole reply shorter than the minimum is still said, as one piece, and so is a short last piece', () => {
    expect(splitWhole(['Got it. Done.']).pieces).toEqual([['Got it. Done.', 'whole']]);
    expect(splitWhole(['Here is the whole first thought for you now. Done.']).pieces).toEqual([['Here is the whole first thought for you now.', 'first-sentence'], ['Done.', 'rest']]);
  });

  it('says when what it holds is under the minimum', () => {
    const s = createSplitter({ early: false, group: true, minWords: MIN_PIECE_WORDS, onPiece: () => undefined });
    s.push('Sure thing. ');
    expect([s.held, s.short]).toEqual([true, true]);
    expect(createSplitter({ group: true, onPiece: () => undefined }).short).toBe(false);
  });

  it('the mouth: a short opening is not let go because nothing plays yet, but is at a tool call; barge-in still cuts at once', async () => {
    let clock = 0;
    const engine = new ScriptEngine('none');
    const mouth = new Mouth({ engine, voice: 'v', out: recorder().out, now: () => clock, pieces: 'whole' });
    const r = mouth.reply('ln_1');
    r.text('Sure, one sec. ');
    await settle();
    // with acknowledgement-free text and nothing playing, longer pieces would have let it go at once; whole thoughts wait
    expect(engine.calls).toHaveLength(0);
    r.tool('get_overview');
    await settle();
    expect(engine.calls.map((c) => c.req.text)).toEqual(['Sure, one sec.']);
    engine.calls[0]!.chunk(pcmOf(1, 24_000), 24_000);
    r.text('The build passed and every test is green now. And more ');
    await settle();
    clock = 200;
    const cut = mouth.cut('barge-in');
    expect(engine.calls[0]!.signal.aborted).toBe(true);
    expect(cut.replies[0]).toMatchObject({ heardText: 'Sure, one sec.', heardMs: 200, unsaidText: 'The build passed and every test is green now.' });
    mouth.close();
  });

  it('the mouth: an opening of eight words or more goes at once, without a clause cut', async () => {
    const engine = new ScriptEngine('none', steady(() => 24_000, 1));
    const mouth = new Mouth({ engine, voice: 'v', out: recorder().out, pieces: 'whole' });
    const r = mouth.reply('ln_1');
    feed(r, ['Okay, that makes sense, I will go with that one. Sent.']);
    await r.done;
    expect(engine.requests.map((x) => x.text)).toEqual(['Okay, that makes sense, I will go with that one.', 'Sent.']);
    mouth.close();
  });
});
