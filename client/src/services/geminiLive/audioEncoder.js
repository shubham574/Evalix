/**
 * Microphone audio → Gemini Live input format (mono PCM16 little-endian, 16 kHz, base64).
 *
 * Browsers capture at the hardware rate (usually 44.1 or 48 kHz). Naive sample dropping
 * aliases high frequencies into the speech band, so downsampling applies a windowed-sinc
 * low-pass FIR first, then linear interpolation at the target rate. The resampler is
 * streaming: filter history and fractional position carry across chunks, so chunk
 * boundaries introduce no clicks or drift.
 */

export const LIVE_INPUT_SAMPLE_RATE = 16000;
export const LIVE_INPUT_MIME_TYPE = `audio/pcm;rate=${LIVE_INPUT_SAMPLE_RATE}`;

/** Blackman-windowed sinc low-pass. `cutoff` is normalised to the input rate (0..0.5). */
export const designLowPass = (taps, cutoff) => {
  const h = new Float32Array(taps);
  const mid = (taps - 1) / 2;
  let sum = 0;
  for (let n = 0; n < taps; n += 1) {
    const x = n - mid;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * n) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * n) / (taps - 1));
    h[n] = sinc * w;
    sum += h[n];
  }
  for (let n = 0; n < taps; n += 1) h[n] /= sum; // unity DC gain
  return h;
};

export class StreamingResampler {
  constructor(inputRate, outputRate = LIVE_INPUT_SAMPLE_RATE, { taps = 63 } = {}) {
    if (!(inputRate > 0) || !(outputRate > 0)) throw new Error('Sample rates must be positive');
    this.inputRate = inputRate;
    this.outputRate = outputRate;
    this.ratio = inputRate / outputRate;
    this.downsampling = inputRate > outputRate;
    this.taps = this.downsampling ? taps : 1;
    // Cut off slightly below the output Nyquist to leave a transition band.
    this.filter = this.downsampling ? designLowPass(this.taps, (0.45 * outputRate) / inputRate) : new Float32Array([1]);
    this.history = new Float32Array(this.taps - 1);
    this.position = 0; // read position, relative to the start of the current chunk
    this.previous = 0; // last filtered sample of the previous chunk (index -1)
  }

  reset() {
    this.history.fill(0);
    this.position = 0;
    this.previous = 0;
  }

  /** @param {Float32Array} input @returns {Float32Array} */
  process(input) {
    if (!input || input.length === 0) return new Float32Array(0);
    if (this.inputRate === this.outputRate) return Float32Array.from(input);

    let filtered = input;
    if (this.downsampling) {
      const hist = this.history.length;
      const buf = new Float32Array(hist + input.length);
      buf.set(this.history, 0);
      buf.set(input, hist);
      filtered = new Float32Array(input.length);
      const h = this.filter;
      for (let i = 0; i < input.length; i += 1) {
        const base = i + hist;
        let acc = 0;
        for (let k = 0; k < h.length; k += 1) acc += h[k] * buf[base - k];
        filtered[i] = acc;
      }
      if (hist > 0) this.history = buf.slice(buf.length - hist);
    }

    const last = filtered.length - 1;
    const out = new Float32Array(Math.ceil((filtered.length - this.position) / this.ratio) + 1);
    let count = 0;
    while (this.position <= last) {
      const i0 = Math.floor(this.position);
      const frac = this.position - i0;
      const a = i0 < 0 ? this.previous : filtered[i0];
      const b = i0 + 1 <= last ? filtered[i0 + 1] : a;
      out[count] = a + (b - a) * frac;
      count += 1;
      this.position += this.ratio;
    }
    this.position -= filtered.length;
    this.previous = filtered[last];
    return out.subarray(0, count);
  }
}

/** Float [-1, 1] → signed 16-bit PCM (clamped). */
export const floatTo16BitPCM = (float32) => {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i += 1) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
};

/** Int16 samples → base64 of explicit little-endian bytes. */
export const int16ToBase64 = (int16) => {
  const bytes = new Uint8Array(int16.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < int16.length; i += 1) view.setInt16(i * 2, int16[i], true);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
};

/** Root-mean-square level of a float frame (0..1), for the visualizer. */
export const rmsLevel = (float32) => {
  if (!float32?.length) return 0;
  let sum = 0;
  for (let i = 0; i < float32.length; i += 1) sum += float32[i] * float32[i];
  return Math.sqrt(sum / float32.length);
};

/** One-shot convenience: Float32 frame at `inputRate` → base64 PCM16 at 16 kHz. */
export const encodeForLive = (resampler, float32) => int16ToBase64(floatTo16BitPCM(resampler.process(float32)));
