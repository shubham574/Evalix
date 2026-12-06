import { useCallback, useEffect, useRef, useState } from 'react';
import { PlaybackScheduler } from '../services/geminiLive/playbackScheduler';
import { decodeLiveAudio, sampleRateFromMime } from '../services/geminiLive/audioDecoder';

/**
 * Progressive playback of Gemini's 24 kHz PCM16 stream. One AudioContext and one scheduler for
 * the component's lifetime (refs). `clear()` is the barge-in path.
 */
export const useLiveAudioPlayback = ({ onIdle } = {}) => {
  const [isPlaying, setIsPlaying] = useState(false);
  const [level, setLevel] = useState(0);
  const ctxRef = useRef(null);
  const schedulerRef = useRef(null);
  const analyserRef = useRef(null);
  const rafRef = useRef(null);
  const onIdleRef = useRef(onIdle);

  useEffect(() => {
    onIdleRef.current = onIdle;
  }, [onIdle]);

  const ensure = useCallback(() => {
    if (schedulerRef.current) return schedulerRef.current;
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.connect(ctx.destination);
    ctxRef.current = ctx;
    analyserRef.current = analyser;
    schedulerRef.current = new PlaybackScheduler({
      audioContext: ctx,
      destination: analyser,
      onPlaybackStart: () => setIsPlaying(true),
      onPlaybackIdle: () => {
        setIsPlaying(false);
        onIdleRef.current?.();
      },
    });
    const data = new Uint8Array(analyser.frequencyBinCount);
    let last = 0;
    const tick = (t) => {
      if (t - last > 80) {
        last = t;
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i += 1) {
          const v = (data[i] - 128) / 128;
          sum += v * v;
        }
        setLevel(Math.min(1, Math.sqrt(sum / data.length) * 4));
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return schedulerRef.current;
  }, []);

  /** Must be called from a user gesture once (browser autoplay policy). */
  const unlock = useCallback(async () => {
    ensure();
    if (ctxRef.current?.state === 'suspended') await ctxRef.current.resume();
  }, [ensure]);

  const enqueueBase64 = useCallback(
    (b64, mimeType) => {
      const scheduler = ensure();
      if (ctxRef.current?.state === 'suspended') ctxRef.current.resume().catch(() => {});
      scheduler.enqueue(decodeLiveAudio(b64), sampleRateFromMime(mimeType));
    },
    [ensure]
  );

  const clear = useCallback(() => {
    schedulerRef.current?.clear();
  }, []);

  useEffect(
    () => () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      schedulerRef.current?.clear();
      if (ctxRef.current && ctxRef.current.state !== 'closed') ctxRef.current.close().catch(() => {});
      schedulerRef.current = null;
      ctxRef.current = null;
    },
    []
  );

  return { unlock, enqueueBase64, clear, isPlaying, level };
};
