/**
 * Gemini Live output audio (base64 PCM16 little-endian, 24 kHz mono) → Float32 for Web Audio.
 */

export const LIVE_OUTPUT_SAMPLE_RATE = 24000;

/** Parse the sample rate from a mime type such as `audio/pcm;rate=24000`. */
export const sampleRateFromMime = (mimeType, fallback = LIVE_OUTPUT_SAMPLE_RATE) => {
  const m = /rate=(\d+)/i.exec(String(mimeType || ''));
  const rate = m ? Number(m[1]) : NaN;
  return Number.isFinite(rate) && rate > 0 ? rate : fallback;
};

export const base64ToBytes = (b64) => {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

/** Little-endian PCM16 bytes → Float32 [-1, 1). A trailing odd byte is ignored. */
export const pcm16BytesToFloat32 = (bytes) => {
  const count = Math.floor(bytes.length / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) out[i] = view.getInt16(i * 2, true) / 0x8000;
  return out;
};

export const decodeLiveAudio = (b64) => pcm16BytesToFloat32(base64ToBytes(b64));
