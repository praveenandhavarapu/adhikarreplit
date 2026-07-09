// ============================================================================
// useVoiceCapture — records the citizen's actual voice as an audio clip while
// silently transcribing it in the background.
//
//   • MediaRecorder captures the real audio blob (played back as a voice note
//     and uploaded for the officer to hear).
//   • The browser Web Speech API runs in parallel, continuous mode, purely to
//     produce a transcript that feeds the backend classifier — it is NEVER
//     shown in the input box (that was the old behaviour the user disliked).
//
// The transcript is best-effort: on browsers without speech recognition the
// clip is still recorded, and the caller falls back to asking the citizen to
// type when no transcript comes back.
// ============================================================================
import { useCallback, useEffect, useRef, useState } from 'react';

const LOCALE: Record<string, string> = {
  hi: 'hi-IN', ta: 'ta-IN', te: 'te-IN', bn: 'bn-IN', or: 'or-IN',
  mr: 'mr-IN', gu: 'gu-IN', pa: 'pa-IN', kn: 'kn-IN', ml: 'ml-IN',
  ur: 'ur-IN', as: 'as-IN', en: 'en-IN',
};

export interface VoiceResult {
  blob: Blob;
  mime: string;
  transcript: string;
  durationMs: number;
}

interface VoiceController {
  supported: boolean;      // MediaRecorder available (audio capture possible)
  recording: boolean;
  start: () => Promise<void>;
  stop: () => void;        // resolves via the onDone callback passed to start
}

function pickMime(): string {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
  const MR: any = (window as any).MediaRecorder;
  if (MR && typeof MR.isTypeSupported === 'function') {
    for (const c of candidates) if (MR.isTypeSupported(c)) return c;
  }
  return '';
}

export function useVoiceCapture(
  lang: string,
  onDone: (result: VoiceResult) => void,
): VoiceController {
  const [supported, setSupported] = useState(false);
  const [recording, setRecording] = useState(false);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const transcriptRef = useRef<string>('');   // accumulated FINAL results
  const interimRef = useRef<string>('');       // latest not-yet-final partial
  const startedAtRef = useRef<number>(0);
  const recognitionRef = useRef<any>(null);
  const mimeRef = useRef<string>('');
  const stoppingRef = useRef<boolean>(false);  // user tapped stop
  const finalizeRef = useRef<() => void>(() => {}); // set per-recording

  useEffect(() => {
    setSupported(
      typeof (window as any).MediaRecorder !== 'undefined' &&
      !!navigator.mediaDevices?.getUserMedia,
    );
  }, []);

  const cleanup = useCallback(() => {
    try { recognitionRef.current?.stop(); } catch { /* no-op */ }
    recognitionRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, []);

  const start = useCallback(async () => {
    chunksRef.current = [];
    transcriptRef.current = '';
    interimRef.current = '';
    stoppingRef.current = false;
    const mime = pickMime();
    mimeRef.current = mime;

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    streamRef.current = stream;

    const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    recorderRef.current = recorder;
    recorder.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };
    recorder.onstop = () => {
      const usedMime = recorder.mimeType || mime || 'audio/webm';
      const blob = new Blob(chunksRef.current, { type: usedMime });
      const durationMs = Date.now() - startedAtRef.current;
      cleanup();
      setRecording(false);
      onDone({ blob, mime: usedMime, transcript: transcriptRef.current.trim(), durationMs });
    };

    // finalize(): fold any trailing partial into the transcript, then stop the
    // recorder (which delivers the clip + full transcript via onstop). Guarded
    // so the onend handler and the safety timeout can't fire it twice.
    let finalized = false;
    const finalize = () => {
      if (finalized) return;
      finalized = true;
      const leftover = interimRef.current.trim();
      if (leftover) transcriptRef.current += (transcriptRef.current ? ' ' : '') + leftover;
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* no-op */ }
    };
    finalizeRef.current = finalize;

    // Parallel silent transcription (best-effort). We keep FINAL results and
    // restart recognition whenever Chrome ends it on a pause, so long notes with
    // multiple sentences are captured — not just the first phrase.
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (SR) {
      try {
        const rec = new SR();
        rec.lang = LOCALE[lang] || 'hi-IN';
        rec.continuous = true;
        rec.interimResults = true;
        rec.maxAlternatives = 1;
        rec.onresult = (e: any) => {
          let interim = '';
          for (let i = e.resultIndex; i < e.results.length; i++) {
            const r = e.results[i];
            const t = r[0]?.transcript || '';
            if (!t) continue;
            if (r.isFinal) {
              transcriptRef.current += (transcriptRef.current ? ' ' : '') + t.trim();
              interimRef.current = '';
            } else {
              interim += t;
            }
          }
          if (interim) interimRef.current = interim.trim();
        };
        rec.onend = () => {
          if (stoppingRef.current) {
            finalize();               // user stopped → wrap up with final text
          } else if (recorder.state === 'recording') {
            try { rec.start(); } catch { /* already restarting */ }
          }
        };
        rec.onerror = () => { /* keep recording audio; onend drives recovery */ };
        recognitionRef.current = rec;
        rec.start();
      } catch { /* STT unavailable — audio still records */ }
    }

    startedAtRef.current = Date.now();
    recorder.start();
    setRecording(true);
  }, [lang, onDone, cleanup]);

  const stop = useCallback(() => {
    stoppingRef.current = true;
    const rec = recognitionRef.current;
    if (rec) {
      // Ask recognition to stop; its onend fires the final result then finalize.
      try { rec.stop(); } catch { finalizeRef.current(); }
      // Safety net: if onend never arrives (some browsers), finalize anyway.
      setTimeout(() => finalizeRef.current(), 1400);
    } else {
      finalizeRef.current();
    }
  }, []);

  useEffect(() => () => cleanup(), [cleanup]);

  return { supported, recording, start, stop };
}

// Read a Blob as a base64 string (no data-URL prefix) for JSON upload.
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onloadend = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(blob);
  });
}
