/**
 * AudioWorklet: captures mono Float32 microphone frames off the main thread and posts them in
 * ~40 ms batches (transferred, not copied). Resampling to 16 kHz and PCM16 encoding happen
 * on the main thread in audioEncoder.js, which is unit tested.
 */
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const batchMs = options?.processorOptions?.batchMs || 40;
    this.batchSize = Math.max(128, Math.round((sampleRate * batchMs) / 1000));
    this.buffer = new Float32Array(this.batchSize);
    this.offset = 0;
    this.active = true;
    this.port.onmessage = (event) => {
      if (event.data === 'stop') this.active = false;
    };
  }

  process(inputs) {
    if (!this.active) return false;
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const channels = input.length;
    const frames = input[0].length;
    for (let i = 0; i < frames; i += 1) {
      // Downmix to mono.
      let s = 0;
      for (let c = 0; c < channels; c += 1) s += input[c][i];
      this.buffer[this.offset] = s / channels;
      this.offset += 1;
      if (this.offset === this.batchSize) {
        const out = this.buffer;
        this.port.postMessage(out, [out.buffer]);
        this.buffer = new Float32Array(this.batchSize);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
