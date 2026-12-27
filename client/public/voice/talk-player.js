/* global AudioWorkletProcessor, registerProcessor, sampleRate */
/**
 * Voice talk's speaker (2026-11-17; client/src/voice/talk.ts, qa/voice-proof/BUILD-PLAN.md package J): an audio worklet
 * that plays the service's speech chunks back to back without a gap, each at the sample rate it carries (44.1 kHz from
 * Drama 3, 24 kHz from others), read with linear interpolation, so audio already queued keeps its own rate when the next
 * chunk's differs. Served as it is from client/public, like talk-mic.js. Ported from the proof's play-worklet.js, with
 * each chunk's sequence kept so the page can say what was played.
 *
 * Messages in: { type: 'chunk', seq, rate, pcm } (pcm an ArrayBuffer of 16-bit little-endian mono samples);
 * { type: 'cut', fromSeq } drops every queued chunk from fromSeq on, the one playing included, so the sound stops at once.
 * Messages out: { type: 'started' } when sound begins after silence; { type: 'played', seq, drained } when chunks up to
 * seq have been played to their end (at most about every 100 ms while playing, and at once when nothing is left).
 */
const MAX_QUEUED_SECONDS = 120;
const REPORT_MS = 100;

class TalkPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    /** Chunks waiting or playing, oldest first: { seq, step, data, pos, seconds }; pos is fractional, in the chunk's samples. */
    this.queue = [];
    this.queued = 0;
    this.playing = false;
    this.done = -1;
    this.reported = -1;
    this.since = 0;
    this.port.onmessage = (e) => this.receive(e.data);
  }

  receive(m) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'chunk') {
      const s = new Int16Array(m.pcm);
      if (!s.length || !(m.rate > 0)) return;
      const seconds = s.length / m.rate;
      // full (two minutes queued): drop rather than grow; the service never sends this far ahead
      if (this.queued + seconds > MAX_QUEUED_SECONDS) return;
      const data = new Float32Array(s.length);
      for (let i = 0; i < s.length; i++) data[i] = s[i] / 32768;
      this.queue.push({ seq: m.seq, step: m.rate / sampleRate, data, pos: 0, seconds });
      this.queued += seconds;
    } else if (m.type === 'cut') {
      this.queue = this.queue.filter((c) => c.seq < m.fromSeq);
      this.queued = this.queue.reduce((t, c) => t + c.seconds, 0);
      if (!this.queue.length && this.playing) {
        this.playing = false;
        this.report(true);
      }
    }
  }

  /** The newest chunk played to its end, and whether anything is left. */
  report(drained) {
    this.since = 0;
    if (this.done < 0) return;
    this.reported = this.done;
    this.port.postMessage({ type: 'played', seq: this.done, drained });
  }

  finish() {
    const c = this.queue.shift();
    this.queued -= c.seconds;
    this.done = c.seq;
  }

  process(_inputs, outputs) {
    const channels = outputs[0];
    const out = channels && channels[0];
    if (!out) return true;
    for (let i = 0; i < out.length; i++) {
      let head = this.queue[0];
      while (head && head.pos >= head.data.length) {
        // the time past the end of this chunk carries into the next one, at the next one's rate
        const over = (head.pos - head.data.length) / head.step;
        this.finish();
        head = this.queue[0];
        if (head) head.pos += over * head.step;
      }
      if (!head) {
        out[i] = 0;
        continue;
      }
      if (!this.playing) {
        this.playing = true;
        this.port.postMessage({ type: 'started' });
      }
      const j = Math.floor(head.pos), f = head.pos - j;
      const a = head.data[j];
      const b = j + 1 < head.data.length ? head.data[j + 1] : this.queue[1] ? this.queue[1].data[0] : a;
      out[i] = a + (b - a) * f;
      head.pos += head.step;
    }
    this.since += out.length;
    if (this.playing && !this.queue.length) {
      this.playing = false;
      this.report(true);
    } else if (this.done > this.reported && this.since >= (sampleRate * REPORT_MS) / 1000) this.report(false);
    for (let c = 1; c < channels.length; c++) channels[c].set(out);
    return true;
  }
}

registerProcessor('talk-player', TalkPlayer);
