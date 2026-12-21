import { useCallback, useEffect, useRef, useState } from 'react';
import { StreamingResampler, encodeForLive, rmsLevel, LIVE_INPUT_SAMPLE_RATE } from '../services/geminiLive/audioEncoder';

const WORKLET_URL = `${import.meta.env.BASE_URL || '/'}worklets/pcm-capture-processor.js`;

// A dead or OS-muted input (privacy switch, Bluetooth headset that switched profiles) delivers
// digital silence: the candidate talks and nothing happens. Even with noise suppression a live
// microphone is never this quiet for seconds. VOICE_RMS marks a sound loud enough to be speech.
const DIGITAL_SILENCE_RMS = 0.00002;
const SILENT_AFTER_MS = 4000;
const VOICE_RMS = 0.02;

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
  const [inputSilent, setInputSilent] = useState(false);
  const [heardVoice, setHeardVoice] = useState(false);
  const [deviceLabel, setDeviceLabel] = useState('');

  const streamRef = useRef(null);
  const ctxRef = useRef(null);
  const nodeRef = useRef(null);
  const sourceRef = useRef(null);
  const resamplerRef = useRef(null);
  const mutedRef = useRef(false);
  const onChunkRef = useRef(onChunk);
  const startingRef = useRef(null);
  const lastLevelUpdate = useRef(0);
  const lastSoundAt = useRef(0);
  const silentRef = useRef(false);
  const heardVoiceRef = useRef(false);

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
    silentRef.current = false;
    setInputSilent(false);
    heardVoiceRef.current = false;
    setHeardVoice(false);
  }, []);

  const start = useCallback(async ({ deviceId } = {}) => {
    if (streamRef.current) return;
    if (startingRef.current) return startingRef.current;
    setError(null);
    const run = (async () => {
      try {
        if (!window.AudioWorkletNode) throw new Error('This browser does not support AudioWorklet');
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        if (startingRef.current !== run) {
          stream.getTracks().forEach((t) => t.stop()); // stopped while waiting for permission
          return;
        }
        const ctx = new AudioContext();
        // Created after awaits (permission, token, socket): it can start suspended.
        if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
        ctx.onstatechange = () => {
          if (ctx.state === 'suspended' && ctxRef.current === ctx) ctx.resume().catch(() => {});
        };
        await ctx.audioWorklet.addModule(WORKLET_URL);
        const [track] = stream.getAudioTracks();
        setDeviceLabel(track?.label || '');
        if (track) {
          // The OS stopped delivering audio (privacy switch, device unplugged).
          track.onmute = () => {
            silentRef.current = true;
            setInputSilent(true);
          };
          track.onunmute = () => {
            lastSoundAt.current = performance.now();
            silentRef.current = false;
            setInputSilent(false);
          };
          track.onended = () => {
            setError('The microphone was disconnected. Choose another microphone to continue.');
          };
        }
        lastSoundAt.current = performance.now();
        const source = ctx.createMediaStreamSource(stream);
        const node = new AudioWorkletNode(ctx, 'pcm-capture-processor', { processorOptions: { batchMs: 40 } });
        resamplerRef.current = new StreamingResampler(ctx.sampleRate, LIVE_INPUT_SAMPLE_RATE);
        node.port.onmessage = (event) => {
          const frame = event.data;
          const now = performance.now();
          if (!mutedRef.current) {
            const rms = rmsLevel(frame);
            if (!heardVoiceRef.current && rms > VOICE_RMS) {
              heardVoiceRef.current = true;
              setHeardVoice(true);
            }
            if (rms > DIGITAL_SILENCE_RMS) {
              lastSoundAt.current = now;
              if (silentRef.current) {
                silentRef.current = false;
                setInputSilent(false);
              }
            } else if (!silentRef.current && now - lastSoundAt.current > SILENT_AFTER_MS) {
              silentRef.current = true;
              setInputSilent(true);
            }
          }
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
    lastSoundAt.current = performance.now();
    setIsMuted(muted);
    streamRef.current?.getAudioTracks().forEach((t) => {
      t.enabled = !muted;
    });
  }, []);

  useEffect(() => stop, [stop]);

  /** Restart capture on another input device (the candidate picked one after a silence warning). */
  const switchDevice = useCallback(
    async (deviceId) => {
      const wasMuted = mutedRef.current;
      stop();
      await start({ deviceId });
      if (wasMuted) setMuted(true);
    },
    [start, stop, setMuted]
  );

  return { start, stop, switchDevice, isCapturing, isMuted, setMuted, level, error, inputSilent, heardVoice, deviceLabel };
};
