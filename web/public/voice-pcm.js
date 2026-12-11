class VoicePcm extends AudioWorkletProcessor {
  frame = new Int16Array(1600);
  offset = 0;
  phase = 0;
  sum = 0;
  count = 0;
  stopped = false;

  constructor() {
    super();
    this.port.onmessage = () => {
      this.stopped = true;
      if (this.offset) this.flush();
      this.port.postMessage('stop');
    };
  }

  flush() {
    this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
    this.frame = new Int16Array(1600);
    this.offset = 0;
  }

  process(inputs) {
    if (this.stopped) return false;
    for (const sample of inputs[0]?.[0] ?? []) {
      this.sum += sample;
      this.count++;
      this.phase += 16000;
      if (this.phase < sampleRate) continue;
      this.phase -= sampleRate;
      this.frame[this.offset++] = Math.max(-32768, Math.min(32767, this.sum * 32768 / this.count));
      this.sum = this.count = 0;
      if (this.offset === this.frame.length) this.flush();
    }
    return true;
  }
}

registerProcessor('voice-pcm', VoicePcm);
