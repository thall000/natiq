"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { TURN, calibratedThreshold, createTurnDetector } from "../../../lib/voiceTurn.mjs";

const STATUS = {
  INIT: "init",
  CALIBRATING: "calibrating",
  LISTENING: "listening",
  RECORDING: "recording",
  TRANSCRIBING: "transcribing",
  MIC_ERROR: "mic_error",
  TRANSCRIBE_ERROR: "transcribe_error",
  NO_SPEECH: "no_speech",
};
const STOP_TIMEOUT_MS = 2500;
const TRANSCRIBE_TIMEOUT_MS = 35000;
const RETRY_DELAY_MS = 1500;

const noopSubscribe = () => () => {};
function getVadDebugClientSnapshot() {
  return process.env.NODE_ENV !== "production" &&
    new URLSearchParams(window.location.search).get("vaddebug") === "1";
}
function getVadDebugServerSnapshot() { return false; }

function readRms(analyser, dataArray) {
  analyser.getByteTimeDomainData(dataArray);
  let sum = 0;
  for (const value of dataArray) sum += ((value - 128) / 128) ** 2;
  return Math.sqrt(sum / dataArray.length);
}

function audioFilename(type) {
  if (type.includes("mp4")) return "turn.mp4";
  if (type.includes("ogg")) return "turn.ogg";
  if (type.includes("wav")) return "turn.wav";
  return "turn.webm";
}

// The parent owns the microphone for the whole call. Each user turn gets one
// recorder, one bounded transcription, and one automatic handover.
export default function HandsFreeRecorder({ stream, audioContext, onTranscriptReady, micGatedRef, onQuotaReached }) {
  const [status, setStatus] = useState(STATUS.INIT);
  const callbackRef = useRef(onTranscriptReady);
  const quotaCallbackRef = useRef(onQuotaReached);
  useEffect(() => { callbackRef.current = onTranscriptReady; quotaCallbackRef.current = onQuotaReached; }, [onTranscriptReady, onQuotaReached]);

  const barRefs = useRef([]);
  const debugRmsRef = useRef(null);
  const debugThresholdRef = useRef(null);
  const debugBarRef = useRef(null);
  const debugGatedRef = useRef(null);
  const vadDebugEnabled = useSyncExternalStore(noopSubscribe, getVadDebugClientSnapshot, getVadDebugServerSnapshot);

  useEffect(() => {
    let active = true;
    let epoch = 0;
    let source, analyser, recorder, controller;
    let sampler, deadline, stopTimer, requestTimer, retry;
    let calibrationStart = null, samples = [], chunks = [], detector, threshold = 0.012;
    let finishing = false;

    function paint(rms, gated) {
      const amplified = Math.min(1, rms * 14);
      barRefs.current.forEach((bar, i) => {
        if (!bar) return;
        const variance = 0.65 + 0.35 * Math.sin(i * 1.7 + performance.now() / 180);
        bar.style.transform = `scaleY(${Math.max(0.12, amplified * variance)})`;
      });
      if (debugRmsRef.current) debugRmsRef.current.textContent = rms.toFixed(4);
      if (debugThresholdRef.current) debugThresholdRef.current.textContent = threshold.toFixed(4);
      if (debugGatedRef.current) debugGatedRef.current.textContent = String(gated);
      if (debugBarRef.current) {
        debugBarRef.current.style.width = `${Math.min(100, rms / (threshold * 2) * 100)}%`;
        debugBarRef.current.style.background = rms > threshold ? "#e05d44" : "#4caf50";
      }
    }

    function stopSampling() {
      clearInterval(sampler);
      clearTimeout(deadline);
      sampler = deadline = undefined;
      source?.disconnect();
      analyser?.disconnect();
      source = analyser = undefined;
      paint(0, false);
    }

    function cleanupCapture() {
      stopSampling();
      clearTimeout(stopTimer);
      clearTimeout(requestTimer);
      controller?.abort();
      controller = undefined;
      if (recorder) {
        recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
        if (recorder.state !== "inactive") {
          try { recorder.stop(); } catch {}
        }
        recorder = undefined;
      }
    }

    function restart(nextStatus) {
      cleanupCapture();
      if (!active) return;
      finishing = true;
      ++epoch; // invalidate any pending callbacks from the old capture
      setStatus(nextStatus);
      retry = setTimeout(start, RETRY_DELAY_MS);
    }

    async function transcribe(blob, turnEpoch) {
      if (!active || turnEpoch !== epoch) return;
      if (!blob.size) { restart(STATUS.NO_SPEECH); return; }
      setStatus(STATUS.TRANSCRIBING);
      const abort = new AbortController();
      controller = abort;
      requestTimer = setTimeout(() => abort.abort(), TRANSCRIBE_TIMEOUT_MS);
      try {
        const body = new FormData();
        body.append("audio", blob, audioFilename(blob.type));
        const res = await fetch("/api/transcribe", { method: "POST", body, signal: abort.signal });
        const data = await res.json();
        if (!active || turnEpoch !== epoch) return;
        if (data?.error === "rate_limited") {
          cleanupCapture();
          quotaCallbackRef.current?.(data.reason);
          return;
        }
        if (!res.ok) throw new Error("Transcription request failed");
        if (!active || turnEpoch !== epoch) return;
        const transcript = typeof data.transcript === "string" ? data.transcript.trim() : "";
        if (!transcript) { restart(STATUS.NO_SPEECH); return; }
        callbackRef.current?.(transcript);
      } catch {
        if (active && turnEpoch === epoch) restart(STATUS.TRANSCRIBE_ERROR);
      } finally {
        if (turnEpoch === epoch) {
          clearTimeout(requestTimer);
          controller = undefined;
        }
      }
    }

    function finish(result) {
      if (!active || finishing) return;
      finishing = true;
      stopSampling();
      if (result !== "speech" || !recorder) { restart(STATUS.NO_SPEECH); return; }
      const turnEpoch = epoch;
      const current = recorder;
      setStatus(STATUS.TRANSCRIBING);
      // Browser events can fail or arrive late: never leave the user waiting
      // forever for MediaRecorder.onstop.
      stopTimer = setTimeout(() => {
        if (active && turnEpoch === epoch) restart(STATUS.TRANSCRIBE_ERROR);
      }, STOP_TIMEOUT_MS);
      current.onstop = () => {
        clearTimeout(stopTimer);
        if (!active || turnEpoch !== epoch) return;
        const type = current.mimeType || chunks[0]?.type || "audio/webm";
        const blob = new Blob(chunks, { type });
        recorder = undefined;
        transcribe(blob, turnEpoch);
      };
      try {
        if (current.state === "inactive") throw new Error("Recorder inactive");
        current.stop();
      } catch { restart(STATUS.TRANSCRIBE_ERROR); }
    }

    function arm() {
      threshold = calibratedThreshold(samples);
      detector = createTurnDetector(performance.now(), threshold);
      chunks = [];
      try {
        recorder = new MediaRecorder(stream);
        recorder.ondataavailable = event => {
          if (event.data.size) chunks.push(event.data);
        };
        recorder.onerror = () => restart(STATUS.TRANSCRIBE_ERROR);
        recorder.start();
        setStatus(STATUS.LISTENING);
      } catch { restart(STATUS.MIC_ERROR); return; }
      // Independent wall-clock cap, even if a noisy room or stalled sampling
      // prevents detection of silence. No permanent active recording.
      clearTimeout(deadline);
      deadline = setTimeout(() => finish(detector?.hasSpeech ? "speech" : "empty"), TURN.maxTurnMs);
    }

    function start() {
      if (!active) return;
      ++epoch;
      finishing = false;
      calibrationStart = null;
      samples = [];
      detector = undefined;
      threshold = 0.012;
      if (!stream || !audioContext) { setStatus(STATUS.MIC_ERROR); return; }
      try {
        source = audioContext.createMediaStreamSource(stream);
        analyser = audioContext.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);
        const data = new Uint8Array(analyser.fftSize);
        setStatus(STATUS.CALIBRATING);
        // Even a stuck playback gate has a bounded recovery path.
        deadline = setTimeout(() => restart(STATUS.MIC_ERROR), 10000);
        sampler = setInterval(() => {
          if (!active || finishing || !analyser) return;
          const now = performance.now();
          const gated = Boolean(micGatedRef?.current);
          const rms = readRms(analyser, data);
          paint(rms, gated);
          if (gated) {
            if (detector) { restart(STATUS.NO_SPEECH); return; }
            calibrationStart = null;
            samples = [];
            return;
          }
          if (!detector) {
            if (calibrationStart === null) calibrationStart = now;
            samples.push(rms);
            if (now - calibrationStart >= TURN.calibrationMs) arm();
            return;
          }
          const hadSpeech = detector.hasSpeech;
          const result = detector.sample(now, rms);
          if (!hadSpeech && detector.hasSpeech) setStatus(STATUS.RECORDING);
          if (result) finish(result);
        }, TURN.sampleMs);
      } catch { restart(STATUS.MIC_ERROR); }
    }

    start();
    return () => {
      active = false;
      ++epoch;
      clearTimeout(retry);
      cleanupCapture();
    };
  }, [stream, audioContext, micGatedRef]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
      {status === STATUS.INIT && (
        <p className="fade-in" style={{ color: "var(--muted)", fontSize: "0.9rem" }}>Mikrofon wird aktiviert …</p>
      )}

      {(status === STATUS.CALIBRATING || status === STATUS.LISTENING || status === STATUS.RECORDING) && (
        <div className="fade-in" style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
          <div className="mic-bars">
            {[0, 1, 2, 3, 4].map((i) => (
              <div key={i} className="mic-bar" ref={(el) => (barRefs.current[i] = el)} />
            ))}
          </div>
          <p style={{ color: "var(--muted)", fontSize: "0.9rem" }}>
            {status === STATUS.CALIBRATING && "Kalibrierung …"}
            {status === STATUS.LISTENING && "Hören zu … sprechen Sie, wenn Sie bereit sind."}
            {status === STATUS.RECORDING && "Sie sprechen …"}
          </p>
        </div>
      )}

      {status === STATUS.TRANSCRIBING && (
        <p className="fade-in" style={{ color: "var(--muted)", fontSize: "0.9rem" }}>Transkription läuft …</p>
      )}
      {status === STATUS.MIC_ERROR && (
        <p className="fade-in form-error">
          Mikrofonzugriff wurde verweigert oder ist nicht verfügbar.
        </p>
      )}
      {status === STATUS.NO_SPEECH && (
        <p className="fade-in" style={{ color: "var(--muted)" }}>Keine Sprache erkannt. Wir hören gleich erneut zu …</p>
      )}
      {status === STATUS.TRANSCRIBE_ERROR && (
        <p className="fade-in form-error">
          Transkription fehlgeschlagen. Wir hören gleich erneut zu …
        </p>
      )}

      {vadDebugEnabled && (
        <div
          style={{
            position: "fixed",
            bottom: "1rem",
            right: "1rem",
            zIndex: 9999,
            background: "rgba(0,0,0,0.85)",
            color: "#fff",
            fontFamily: "monospace",
            fontSize: "0.75rem",
            padding: "0.6rem 0.75rem",
            borderRadius: "6px",
            minWidth: "180px",
          }}
        >
          <div style={{ marginBottom: "0.35rem", opacity: 0.7 }}>VAD debug (?vaddebug=1)</div>
          <div style={{ height: "6px", background: "#333", borderRadius: "3px", marginBottom: "0.35rem", overflow: "hidden" }}>
            <div ref={debugBarRef} style={{ height: "100%", width: "0%", background: "#4caf50" }} />
          </div>
          <div>rms: <span ref={debugRmsRef}>0.0000</span></div>
          <div>threshold: <span ref={debugThresholdRef}>0.0000</span></div>
          <div>gated: <span ref={debugGatedRef}>false</span></div>
          <div>state: {status}</div>
        </div>
      )}
    </div>
  );
}
