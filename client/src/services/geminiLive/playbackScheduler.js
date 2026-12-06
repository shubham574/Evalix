import { LIVE_OUTPUT_SAMPLE_RATE } from './audioDecoder';

/**
 * Gapless, progressive playback of streamed PCM chunks.
 *
 * Each chunk is scheduled to start exactly when the previous one ends (`nextStartTime`), so
 * audio plays as it arrives without waiting for the whole turn. A small lead time absorbs
 * network jitter at the start of a turn. `clear()` implements barge-in: every scheduled
 * source is stopped immediately and the timeline resets.
 */
export class PlaybackScheduler {
  constructor({
    audioContext,
    destination = null,
    sampleRate = LIVE_OUTPUT_SAMPLE_RATE,
    leadTimeSec = 0.05,
    onPlaybackStart = () => {},
    onPlaybackIdle = () => {},
  }) {
    if (!audioContext) throw new Error('PlaybackScheduler requires an AudioContext');
    this.ctx = audioContext;
    this.destination = destination || audioContext.destination;
    this.sampleRate = sampleRate;
    this.leadTimeSec = leadTimeSec;
    this.onPlaybackStart = onPlaybackStart;
    this.onPlaybackIdle = onPlaybackIdle;
    this.nextStartTime = 0;
    this.sources = new Set();
    this.generation = 0; // bumps on clear() so late `ended` events from stopped sources are ignored
  }

  get isPlaying() {
    return this.sources.size > 0;
  }

  /** Seconds of audio queued beyond the current time. */
  get bufferedSeconds() {
    return Math.max(0, this.nextStartTime - this.ctx.currentTime);
  }

  enqueue(float32, sampleRate = this.sampleRate) {
    if (!float32?.length) return null;
    const buffer = this.ctx.createBuffer(1, float32.length, sampleRate);
    buffer.copyToChannel ? buffer.copyToChannel(float32, 0) : buffer.getChannelData(0).set(float32);
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.destination);

    const now = this.ctx.currentTime;
    const wasIdle = this.sources.size === 0;
    const startAt = Math.max(now + (wasIdle ? this.leadTimeSec : 0), this.nextStartTime);
    this.nextStartTime = startAt + buffer.duration;

    const generation = this.generation;
    source.onended = () => {
      if (generation !== this.generation) return;
      this.sources.delete(source);
      try {
        source.disconnect();
      } catch {
        /* already disconnected */
      }
      if (this.sources.size === 0) this.onPlaybackIdle();
    };
    this.sources.add(source);
    source.start(startAt);
    if (wasIdle) this.onPlaybackStart();
    return { startAt, duration: buffer.duration };
  }

  /** Barge-in / interrupt: stop everything now. Returns how many sources were stopped. */
  clear() {
    this.generation += 1;
    const stopped = this.sources.size;
    for (const source of this.sources) {
      try {
        source.onended = null;
        source.stop();
        source.disconnect();
      } catch {
        /* source may not have started yet */
      }
    }
    this.sources.clear();
    this.nextStartTime = 0;
    if (stopped > 0) this.onPlaybackIdle();
    return stopped;
  }
}
