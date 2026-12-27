/* global AudioWorkletProcessor, registerProcessor, sampleRate */
/**
 * Voice talk's microphone (2026-11-17; client/src/voice/talk.ts, qa/voice-proof/BUILD-PLAN.md package J): an audio
 * worklet that averages the audio context's input down to 16 kHz mono and posts 20 ms frames (320 samples) of 16-bit
 * PCM, each as its own ArrayBuffer, handed over rather than copied. The page puts each frame on the call's socket; nothing
 * here decides whether it is sent (mute and the socket being ready are the page's). Served as it is from client/public,
 * the way the remote door's pairing script is: same origin, so the page policy's script-src 'self' admits it in the
 * desktop app and through the door alike. Ported from the proof's mic-worklet.js.
 */
const RATE = 16000;
const FRAME = 320;

class TalkMic extends AudioWorkletProcessor {
  constructor() {
    super();
    // input samples per output sample; the context runs at 44.1 or 48 kHz in practice, never below 16 kHz
    this.ratio = Math.max(1, sampleRate / RATE);
    this.pos = 0;
    this.sum = 0;
    this.n = 0;
    this.frame = new Int16Array(FRAME);
    this.at = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.sum += ch[i];
      this.n += 1;
      this.pos += 1;
      if (this.pos < this.ratio) continue;
      this.pos -= this.ratio;
      const v = Math.max(-1, Math.min(1, this.sum / this.n));
      this.sum = 0;
      this.n = 0;
      this.frame[this.at++] = v < 0 ? v * 32768 : v * 32767;
      if (this.at === FRAME) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(FRAME);
        this.at = 0;
      }
    }
    return true;
  }
}

registerProcessor('talk-mic', TalkMic);
