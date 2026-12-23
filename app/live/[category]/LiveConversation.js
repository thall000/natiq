"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { useSession } from "next-auth/react";
import HandsFreeRecorder from "./HandsFreeRecorder";
import FeedbackDisplay from "../../components/FeedbackDisplay";
import { fetchWithRateLimitRetry, quotaMessage } from "../../../lib/clientApiError";

// Shown instead of a failure message when Groq's daily/rolling token limit is hit —
// a calm, expected-to-recover state, not something broken. See lib/groq.js /
// lib/clientApiError.js for how routes signal this distinctly from a real error.


// Stable diagnostic labels make it possible to distinguish credentials, model
// access and text generation without exposing API responses or secrets.
const CUSTOMER_REPLY_ERRORS = {
  groq_not_configured: "KI-Dienst nicht konfiguriert. (NQ-AI-CONFIG)",
  groq_auth: "KI-Anmeldung fehlgeschlagen. (NQ-AI-AUTH)",
  groq_access: "Kein Zugriff auf das KI-Modell. (NQ-AI-ACCESS)",
  groq_model: "Das KI-Modell ist nicht verfügbar. (NQ-AI-MODEL)",
  groq_network: "KI-Dienst nicht erreichbar. (NQ-AI-NETWORK)",
  groq_empty_reply: "KI hat keine Antwort erzeugt. (NQ-AI-EMPTY)",
  groq_reply: "KI konnte keine Kundenantwort erzeugen. (NQ-AI-REPLY)",
};

const PHASE = {
  INTRO: "intro",
  AI_LOADING: "ai_loading",
  AI_SPEAKING: "ai_speaking",
  USER_TURN: "user_turn",
  PAUSED: "paused",
  ENDING: "ending",
  ENDED: "ended",
};

// [leak-check]/[speak-check] instrumentation is dev-only diagnostic noise for
// tracking down mic-leak and audio-overlap bugs — silent in production builds.
const isDev = process.env.NODE_ENV !== "production";
const devLog = isDev ? (...args) => console.log(...args) : () => {};
const devWarn = isDev ? (...args) => console.error(...args) : () => {};

// How long the VAD gate (see micGatedRef below) stays closed after the AI's last
// sentence truly finishes playing, before HandsFreeRecorder is allowed to calibrate
// or listen. Covers acoustic decay / speaker-to-mic bleed and any audio-pipeline
// buffer flush lag that could otherwise still be audible for a moment after the
// 'ended' event fires.
const VAD_GATE_TAIL_MS = 300;

// Mobile browsers can reject HTMLAudioElement.play() after an asynchronous API
// call. Use the AudioContext unlocked by the user's original Start gesture,
// and bound every asynchronous stage so the microphone cannot remain gated.
const SYNTHESIS_TIMEOUT_MS = 15000;
const DECODE_TIMEOUT_MS = 5000;
const MAX_PLAYBACK_MS = 45000;

function bounded(promise, ms, signal) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(reject, new Error("Audio timeout")), ms);
    const abort = () => finish(reject, new Error("Audio cancelled"));
    function finish(callback, result) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      callback(result);
    }
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    Promise.resolve(promise).then(
      value => finish(resolve, value),
      error => finish(reject, error)
    );
  });
}

async function synthesizeReply(text, signal) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  const timeout = setTimeout(cancel, SYNTHESIS_TIMEOUT_MS);
  try {
    const res = await fetch("/api/speak", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error("Speech synthesis request failed");
    const buffer = await res.arrayBuffer();
    if (!buffer.byteLength) throw new Error("Empty speech audio");
    return buffer;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
  }
}

async function playBuffer(context, bytes, signal, onAudioStart) {
  if (!context || signal.aborted) throw new Error("Audio context unavailable");
  if (context.state !== "running") await bounded(context.resume(), 2500, signal);
  const decoded = await bounded(context.decodeAudioData(bytes), DECODE_TIMEOUT_MS, signal);
  if (!decoded.duration || signal.aborted) throw new Error("Empty or cancelled speech");
  return new Promise((resolve, reject) => {
    const source = context.createBufferSource();
    source.buffer = decoded;
    source.connect(context.destination);
    let settled = false;
    const timeout = setTimeout(() => finish(false), Math.min(MAX_PLAYBACK_MS, decoded.duration * 1000 + 3000));
    const abort = () => finish(false);
    function finish(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      source.onended = null;
      try { source.stop(); } catch {}
      source.disconnect();
      if (ok) resolve();
      else reject(new Error("Customer audio interrupted or timed out"));
    }
    source.onended = () => finish(true);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    try {
      source.start();
      onAudioStart();
    } catch { finish(false); }
  });
}

function speakBrowser(text, signal, onAudioStart) {
  return new Promise((resolve, reject) => {
    const synth = window.speechSynthesis;
    if (!synth || !window.SpeechSynthesisUtterance || signal.aborted) {
      reject(new Error("Browser speech unavailable"));
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "de-DE";
    const voice = synth.getVoices().find(v => v.lang?.toLowerCase().startsWith("de"));
    if (voice) utterance.voice = voice;
    let settled = false;
    const timeout = setTimeout(() => finish(false), 12000);
    let playbackTimeout;
    const abort = () => finish(false);
    function finish(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(playbackTimeout);
      signal.removeEventListener("abort", abort);
      utterance.onstart = utterance.onend = utterance.onerror = null;
      if (ok) resolve();
      else {
        synth.cancel();
        reject(new Error("Browser speech failed"));
      }
    }
    utterance.onstart = () => {
      clearTimeout(timeout);
      playbackTimeout = setTimeout(() => finish(false), MAX_PLAYBACK_MS);
      onAudioStart();
    };
    utterance.onend = () => finish(true);
    utterance.onerror = () => finish(false);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    try { synth.speak(utterance); } catch { finish(false); }
  });
}

export default function LiveConversation({ scenarioPrompt, categoryId, scenarioTitle, ttsMode }) {
  const { data: authSession } = useSession();
  const [phase, setPhase] = useState(PHASE.INTRO);
  const [messages, setMessages] = useState([]);
  const [feedback, setFeedback] = useState(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [errorIsInfo, setErrorIsInfo] = useState(false);
  const [audioStarted, setAudioStarted] = useState(false);
  const endedRef = useRef(false);
  const cancelPlaybackRef = useRef(null);

  // VAD gate: true while the AI's audio is playing (from the moment speak() is
  // called until VAD_GATE_TAIL_MS after its last sentence's 'ended' event), false
  // otherwise. Read every frame by HandsFreeRecorder's calibrate()/monitor() loop —
  // this is what stops the app from calibrating its silence threshold against, or
  // recording, its own TTS bleeding through the speakers into the mic. A ref (not
  // state) because it must be readable synchronously, every animation frame, from
  // inside HandsFreeRecorder without forcing a re-render of either component.
  const micGatedRef = useRef(false);

  // The mic AudioContext + getUserMedia stream for the WHOLE conversation, created
  // once (on "Gespräch starten") and reused for every turn until the conversation
  // ends — not recreated per turn. This is what HandsFreeRecorder now receives as
  // props instead of acquiring its own, removing the per-turn acquire/release cycle
  // (and the whole category of mount/unmount races that came with it) entirely.
  // `mic` (state) is what gets passed to render; `micRef` mirrors it for imperative
  // access from releaseMic()/ensureMicReady(), which must never read refs at render time.
  const [mic, setMic] = useState(null); // { stream, audioContext } | null
  const micRef = useRef(null);
  const micReadyPromiseRef = useRef(null);

  const ensureMicReady = useCallback(() => {
    if (micRef.current) {
      return Promise.resolve();
    }
    if (!micReadyPromiseRef.current) {
      micReadyPromiseRef.current = (async () => {
        // Unlock playback while the click still has user activation, before
        // permission prompts or network requests can consume it.
        const audioContext = new (window.AudioContext || window.webkitAudioContext)();
        const resume = audioContext.resume().catch(() => {});
        try {
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          });
          // Some browsers keep resume pending; don't hang the Start button.
          await Promise.race([resume, new Promise(resolve => setTimeout(resolve, 1500))]);
          if (endedRef.current) {
            stream.getTracks().forEach(track => track.stop());
            await audioContext.close();
            return;
          }
          const value = { stream, audioContext };
          micRef.current = value;
          setMic(value);
          devLog("[leak-check] Conversation mic and playback ready");
        } catch (error) {
          audioContext.close().catch(() => {});
          micReadyPromiseRef.current = null;
          throw error;
        }
      })();
    }
    return micReadyPromiseRef.current;
  }, []);

  const releaseMic = useCallback(() => {
    micReadyPromiseRef.current = null;
    const current = micRef.current;
    if (current) {
      const tracks = current.stream.getTracks();
      tracks.forEach((t) => t.stop());
      devLog(`[leak-check] Conversation mic released: stopped ${tracks.length} track(s)`);
      if (current.audioContext.state !== "closed") {
        current.audioContext
          .close()
          .then(() => devLog("[leak-check] Conversation AudioContext closed"))
          .catch((err) => devWarn(`[leak-check] Conversation AudioContext close() failed: ${err.message}`));
      }
    }
    micRef.current = null;
    setMic(null);
  }, []);

  const stopSpeaking = useCallback(() => {
    cancelPlaybackRef.current?.();
    cancelPlaybackRef.current = null;
    micGatedRef.current = false;
  }, []);

  useEffect(() => {
    return () => {
      stopSpeaking();
      releaseMic();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopSpeaking]);

  // The customer gets one audio request per reply. Keep the microphone
  // gated until real playback ends, or both synthesis paths fail safely.
  const speak = useCallback(async (text, onAudioStart, onDone) => {
    micGatedRef.current = true;
    const controller = new AbortController();
    const { signal } = controller;
    const cancel = () => controller.abort();
    cancelPlaybackRef.current = cancel;
    try {
      if (typeof text !== "string" || !text.trim()) throw new Error("Empty customer reply");
      if (ttsMode === "browser") {
        await speakBrowser(text, signal, onAudioStart);
      } else {
        let started = false;
        try {
          const bytes = await synthesizeReply(text, signal);
          await playBuffer(micRef.current?.audioContext, bytes, signal, () => {
            started = true;
            onAudioStart();
          });
        } catch (err) {
          if (signal.aborted) return;
          devWarn("[speak] Neural voice playback failed:", err.message);
          // Once any actual audio has started, don't repeat the entire reply.
          // Otherwise the browser voice is a free rescue path.
          if (started) throw err;
          await speakBrowser(text, signal, onAudioStart);
          if (!signal.aborted) {
            setErrorMessage("Die natürliche Stimme war nicht verfügbar. Die Geräte-Stimme wurde verwendet.");
            setErrorIsInfo(true);
          }
        }
      }
    } catch (err) {
      if (!signal.aborted) {
        devWarn("[speak] Customer audio unavailable:", err.message);
        setErrorMessage("Die Sprachausgabe ist gerade nicht verfügbar. Lesen Sie die Antwort und sprechen Sie weiter.");
        setErrorIsInfo(true);
      }
    } finally {
      if (!signal.aborted) {
        await new Promise(resolve => setTimeout(resolve, VAD_GATE_TAIL_MS));
        if (!signal.aborted) {
          micGatedRef.current = false;
          if (cancelPlaybackRef.current === cancel) cancelPlaybackRef.current = null;
          onDone();
        }
      }
    }
  }, [ttsMode]);

  const requestNextLine = useCallback(
    async (history) => {
      setPhase(PHASE.AI_LOADING);
      setErrorMessage("");
      setErrorIsInfo(false);
      try {
        // fetchWithRateLimitRetry silently retries once, after Groq's own suggested
        // wait, when that wait is short — the "Der Kunde antwortet …" spinner just
        // stays up a little longer rather than surfacing an error for a transient,
        // fast-recovering limit.
        const result = await fetchWithRateLimitRetry("/api/conversation", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scenarioPrompt, messages: history }),
        });
        if (endedRef.current) return;

        if (!result.ok) {
          if (result.rateLimited) {
            setErrorMessage(quotaMessage(result.reason));
            setErrorIsInfo(true);
          } else {
            setErrorMessage(CUSTOMER_REPLY_ERRORS[result.error] ?? "KI-Kundenantwort fehlgeschlagen. (NQ-AI-UNKNOWN)");
            setErrorIsInfo(false);
          }
          if (history.length === 0) { releaseMic(); setPhase(PHASE.INTRO); }
          else if (result.rateLimited) { releaseMic(); setPhase(PHASE.PAUSED); }
          else setPhase(PHASE.USER_TURN);
          return;
        }

        const data = result.data;
        const nextMessages = [...history, { role: "assistant", content: data.line }];
        setMessages(nextMessages);
        setPhase(PHASE.AI_SPEAKING);
        setAudioStarted(false);
        speak(
          data.line,
          () => setAudioStarted(true),
          () => {
            if (!endedRef.current) setPhase(PHASE.USER_TURN);
          }
        );
      } catch (err) {
        if (endedRef.current) return;
        setErrorMessage("KI-Kundenantwort fehlgeschlagen. (NQ-AI-NETWORK)");
        setErrorIsInfo(false);
        if (history.length === 0) { releaseMic(); setPhase(PHASE.INTRO); }
        else setPhase(PHASE.USER_TURN);
      }
    },
    [scenarioPrompt, speak, releaseMic]
  );

  const handleStart = async () => {
    setErrorMessage("");
    setErrorIsInfo(false);
    try {
      await ensureMicReady();
    } catch (err) {
      setErrorMessage("Mikrofonzugriff wurde verweigert oder ist nicht verfügbar.");
      return;
    }
    requestNextLine([]);
  };

  const handleUserTranscript = useCallback(
    (transcript) => {
      const nextMessages = [...messages, { role: "user", content: transcript }];
      setMessages(nextMessages);
      requestNextLine(nextMessages);
    },
    [messages, requestNextLine]
  );

  const endConversation = useCallback(async () => {
    endedRef.current = true;
    stopSpeaking();
    releaseMic();
    setPhase(PHASE.ENDING);
    setErrorMessage("");
    setErrorIsInfo(false);
    try {
      const result = await fetchWithRateLimitRetry("/api/conversation-feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scenarioPrompt, messages }),
      });

      if (!result.ok) {
        if (result.rateLimited) {
          setErrorMessage(quotaMessage(result.reason));
          setErrorIsInfo(true);
        } else {
          setErrorMessage("Feedback konnte nicht geladen werden. Bitte versuchen Sie es erneut.");
          setErrorIsInfo(false);
        }
        setPhase(PHASE.ENDED);
        return;
      }

      const data = result.data;
      setFeedback(data.feedback);
      setPhase(PHASE.ENDED);

      if (authSession?.user) {
        fetch("/api/progress/conversation", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            category: categoryId,
            scenarioTitle,
            scenarioPrompt,
            score: data.feedback?.score,
            feedback: data.feedback,
          }),
        }).catch(() => {
          // Best-effort save — a failed save shouldn't block showing the feedback.
        });
      }
    } catch (err) {
      setErrorMessage("Feedback konnte nicht geladen werden. Bitte versuchen Sie es erneut.");
      setErrorIsInfo(false);
      setPhase(PHASE.ENDED);
    }
  }, [scenarioPrompt, messages, stopSpeaking, releaseMic, authSession, categoryId, scenarioTitle]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1.25rem" }}>
      {phase === PHASE.INTRO && (
        <div className="card" style={{ borderLeft: "3px solid var(--accent)" }}>
          <h3 style={{ fontSize: "0.95rem", color: "var(--accent)", marginBottom: "0.5rem" }}>
            Regeln
          </h3>
          <p style={{ color: "var(--muted)", fontSize: "0.9rem" }}>
            Sprechen Sie einfach los, wenn Sie bereit sind — die App erkennt automatisch, wenn
            Sie fertig sind, und schickt Ihre Antwort weiter. Es ist kein Aufnahme-Button nötig.
          </p>
        </div>
      )}

      {phase === PHASE.INTRO && (
        <button className="btn" onClick={handleStart} style={{ alignSelf: "flex-start" }}>
          Gespräch starten
        </button>
      )}

      {messages.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}>
          {messages.map((m, i) => (
            <div
              key={i}
              className="card fade-in"
              style={{
                alignSelf: m.role === "assistant" ? "flex-start" : "flex-end",
                maxWidth: "85%",
                borderLeft:
                  m.role === "assistant"
                    ? "3px solid var(--accent-phrasing)"
                    : "3px solid var(--accent)",
              }}
            >
              <p style={{ fontSize: "0.75rem", color: "var(--muted)", marginBottom: "0.35rem" }}>
                {m.role === "assistant" ? "Kunde" : "Sie"}
              </p>
              <p>{m.content}</p>
            </div>
          ))}
        </div>
      )}

      {phase === PHASE.AI_LOADING && (
        <p className="fade-in" style={{ color: "var(--muted)", fontSize: "0.9rem", display: "flex", alignItems: "center", gap: "0.6rem" }}>
          Der Kunde antwortet
          <span className="speaking-indicator">
            <span />
            <span />
            <span />
          </span>
        </p>
      )}

      {phase === PHASE.AI_SPEAKING && (
        <p className="fade-in" style={{ color: "var(--muted)", fontSize: "0.9rem", display: "flex", alignItems: "center", gap: "0.6rem" }}>
          {audioStarted ? "Der Kunde spricht" : "Kunde spricht gleich"}
          {audioStarted && (
            <span className="speaking-indicator">
              <span />
              <span />
              <span />
            </span>
          )}
        </p>
      )}

      {phase === PHASE.USER_TURN && mic && (
        <HandsFreeRecorder
          key={messages.length}
          stream={mic.stream}
          audioContext={mic.audioContext}
          onTranscriptReady={handleUserTranscript}
          micGatedRef={micGatedRef}
          onQuotaReached={(reason) => {
            setErrorMessage(quotaMessage(reason));
            setErrorIsInfo(true);
            releaseMic();
            setPhase(PHASE.PAUSED);
          }}
        />
      )}

      {errorMessage && (
        <p className={`fade-in ${errorIsInfo ? "form-info" : "form-error"}`}>{errorMessage}</p>
      )}

      {phase !== PHASE.INTRO && phase !== PHASE.ENDING && phase !== PHASE.ENDED && (
        <button
          className="btn btn-secondary"
          onClick={endConversation}
          style={{ alignSelf: "flex-start" }}
        >
          Gespräch beenden
        </button>
      )}

      {phase === PHASE.ENDING && (
        <p className="fade-in" style={{ color: "var(--muted)" }}>Feedback wird erstellt …</p>
      )}

      {feedback && <FeedbackDisplay feedback={feedback} />}
    </div>
  );
}
