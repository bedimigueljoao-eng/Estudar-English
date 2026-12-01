export interface RecordedAudioResult {
  blob: Blob;
  mimeType: string;
  durationSec: number;
}

export interface VoiceRecorderSession {
  stop: () => Promise<RecordedAudioResult>;
  cancel: () => void;
}

const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/ogg;codecs=opus',
];

function pickSupportedMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  for (const mime of MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      // ignore unsupported probe
    }
  }
  return '';
}

function encodeWavFromFloat32(samples: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }

  return new Blob([view], { type: 'audio/wav' });
}

function mergeFloat32Chunks(chunks: Float32Array[]): Float32Array {
  const totalLength = chunks.reduce((sum, c) => sum + c.length, 0);
  const result = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function startWebAudioWavFallback(
  stream: MediaStream,
  startedAtMs: number
): VoiceRecorderSession {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('Audio recording is not supported on this device or browser.');
  }

  const ctx = new AudioCtx();
  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const silentGain = ctx.createGain();
  silentGain.gain.value = 0;

  const pcmChunks: Float32Array[] = [];
  processor.onaudioprocess = (ev) => {
    const channel = ev.inputBuffer.getChannelData(0);
    pcmChunks.push(new Float32Array(channel));
  };

  source.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(ctx.destination);

  const cleanup = () => {
    try {
      processor.disconnect();
      source.disconnect();
      silentGain.disconnect();
    } catch {
      // ignore
    }
    stream.getTracks().forEach((t) => t.stop());
    ctx.close().catch(() => {});
  };

  return {
    stop: async () => {
      const sampleRate = ctx.sampleRate || 44100;
      cleanup();
      const merged = mergeFloat32Chunks(pcmChunks);
      const blob = encodeWavFromFloat32(merged, sampleRate);
      return {
        blob,
        mimeType: 'audio/wav',
        durationSec: Math.max(1, Math.round((Date.now() - startedAtMs) / 1000)),
      };
    },
    cancel: cleanup,
  };
}

export function formatMicrophoneError(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
      return 'Microphone permission denied. Allow microphone access in your browser or Android app settings and try again.';
    }
    if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
      return 'No microphone was found on this device.';
    }
    if (err.name === 'NotReadableError' || err.name === 'TrackStartError') {
      return 'Microphone is currently busy in another app. Close other audio apps and try again.';
    }
    if (err.name === 'SecurityError') {
      return 'Microphone requires a secure context (HTTPS or installed app).';
    }
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return 'Could not start voice recording. Check microphone permission and try again.';
}

export async function startVoiceCapture(): Promise<VoiceRecorderSession> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error(
      'Microphone access is unavailable in this browser context (requires HTTPS or Android app).'
    );
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  const startedAtMs = Date.now();

  if (typeof MediaRecorder === 'undefined') {
    return startWebAudioWavFallback(stream, startedAtMs);
  }

  let recorder: MediaRecorder;
  const preferredMime = pickSupportedMimeType();
  try {
    recorder = preferredMime
      ? new MediaRecorder(stream, { mimeType: preferredMime })
      : new MediaRecorder(stream);
  } catch {
    try {
      recorder = new MediaRecorder(stream);
    } catch {
      return startWebAudioWavFallback(stream, startedAtMs);
    }
  }

  const chunks: Blob[] = [];
  let settled = false;

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) {
      chunks.push(ev.data);
    }
  };

  try {
    recorder.start(250);
  } catch {
    return startWebAudioWavFallback(stream, startedAtMs);
  }

  const stopTracks = () => {
    stream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        // ignore
      }
    });
  };

  return {
    stop: () =>
      new Promise<RecordedAudioResult>((resolve, reject) => {
        if (settled) {
          reject(new Error('Recording already stopped.'));
          return;
        }

        const finalize = () => {
          if (settled) return;
          settled = true;
          stopTracks();
          const finalMime = recorder.mimeType || preferredMime || 'audio/webm';
          const blob = new Blob(chunks, { type: finalMime });
          if (blob.size === 0) {
            reject(
              new Error('No audio was captured. Speak closer to the mic for at least 1 second.')
            );
            return;
          }
          resolve({
            blob,
            mimeType: finalMime,
            durationSec: Math.max(1, Math.round((Date.now() - startedAtMs) / 1000)),
          });
        };

        recorder.onstop = finalize;
        recorder.onerror = () => {
          if (settled) return;
          settled = true;
          stopTracks();
          reject(new Error('Audio recorder encountered an error while saving.'));
        };

        if (recorder.state === 'inactive') {
          finalize();
          return;
        }

        try {
          if (typeof recorder.requestData === 'function') {
            recorder.requestData();
          }
        } catch {
          // ignore requestData errors on browsers that don't support it while stopping
        }

        try {
          recorder.stop();
        } catch {
          finalize();
        }
      }),
    cancel: () => {
      settled = true;
      try {
        if (recorder.state !== 'inactive') {
          recorder.stop();
        }
      } catch {
        // ignore
      }
      stopTracks();
    },
  };
}
