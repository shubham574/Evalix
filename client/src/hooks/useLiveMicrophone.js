import { useCallback, useEffect, useRef, useState } from 'react';
import { StreamingResampler, encodeForLive, rmsLevel, LIVE_INPUT_SAMPLE_RATE } from '../services/geminiLive/audioEncoder';

const WORKLET_URL = `${import.meta.env.BASE_URL || '/'}worklets/pcm-capture-processor.js`;

/**
 * Microphone → 16 kHz PCM16 base64 chunks via AudioWorklet.
 * Long-lived objects (stream, context, worklet node) live in refs so re-renders never create
 * duplicate streams; `start()` is idempotent and `stop()` releases the device.
 */
export const useLiveMicrophone = ({ onChunk }) => {
  const [isCapturing, setIsCapturing] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState(null);

  const streamRef = useRef(null);
  const ctxRef = useRef(null);
  const nodeRef = useRef(null);
  const sourceRef = useRef(null);
  const resamplerRef = useRef(null);
  const mutedRef = useRef(false);
  const onChunkRef = useRef(onChunk);
  const startingRef = useRef(null);
  const lastLevelUpdate = useRef(0);

  useEffect(() => {
    onChunkRef.current = onChunk;
  }, [onChunk]);

  const stop = useCallback(() => {
    startingRef.current = null;
    try {
      nodeRef.current?.port.postMessage('stop');
      nodeRef.current?.disconnect();
      sourceRef.current?.disconnect();
    } catch {
      /* already disconnected */
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    if (ctxRef.current && ctxRef.current.state !== 'closed') ctxRef.current.close().catch(() => {});
    nodeRef.current = null;
    sourceRef.current = null;
    streamRef.current = null;
    ctxRef.current = null;
    resamplerRef.current = null;
    setIsCapturing(false);
    setLevel(0);
  }, []);

  const start = useCallback(async () => {
    if (streamRef.current) return;
    if (startingRef.current) return startingRef.current;
    setError(null);
    const run = (async () => {
      try {
        if (!window.AudioWorkletNode) throw new Error('This browser does not support AudioWorklet');
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        if (startingRef.current !== run) {
          stream.getTracks().forEach((t) => t.stop()); // stopped while waiting for permission
          return;
        }
        const ctx = new AudioContext();
        await ctx.audioWorklet.addModule(WORKLET_URL);
        const source = ctx.createMediaStreamSource(stream);
        const node = new AudioWorkletNode(ctx, 'pcm-capture-processor', { processorOptions: { batchMs: 40 } });
        resamplerRef.current = new StreamingResampler(ctx.sampleRate, LIVE_INPUT_SAMPLE_RATE);
        node.port.onmessage = (event) => {
          const frame = event.data;
          const now = performance.now();
          if (now - lastLevelUpdate.current > 80) {
            lastLevelUpdate.current = now;
            setLevel(mutedRef.current ? 0 : Math.min(1, rmsLevel(frame) * 4));
          }
          if (mutedRef.current || !resamplerRef.current) return;
          const b64 = encodeForLive(resamplerRef.current, frame);
          if (b64) onChunkRef.current?.(b64);
        };
        source.connect(node);
        // The worklet must be pulled by the graph; route it to a muted gain so nothing is heard.
        const sink = ctx.createGain();
        sink.gain.value = 0;
        node.connect(sink).connect(ctx.destination);
        streamRef.current = stream;
        ctxRef.current = ctx;
        nodeRef.current = node;
        sourceRef.current = source;
        setIsCapturing(true);
      } catch (err) {
        setError(err?.name === 'NotAllowedError' ? 'Microphone permission was denied.' : err?.message || 'Microphone unavailable');
        stop();
        throw err;
      } finally {
        if (startingRef.current === run) startingRef.current = null;
      }
    })();
    startingRef.current = run;
    return run;
  }, [stop]);

  const setMuted = useCallback((muted) => {
    mutedRef.current = muted;
    setIsMuted(muted);
    streamRef.current?.getAudioTracks().forEach((t) => {
      t.enabled = !muted;
    });
  }, []);

  useEffect(() => stop, [stop]);

  return { start, stop, isCapturing, isMuted, setMuted, level, error };
};
