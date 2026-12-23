import { getGroqApiKey } from "../../../lib/env";
import { parseGroqError } from "../../../lib/groq";
import { guardAiRequest } from "../../../lib/aiBudget";

export const maxDuration = 30;

// Bias transcription toward domain vocabulary that Whisper otherwise frequently
// mis-transcribes (e.g. "Kundenberater" coming out differently every time).
const VOCABULARY_PROMPT =
  "Vorstellungsgespräch und Kundenservice-Rollenspiel für eine Stelle als Kundenberater. " +
  "Themen: Kündigung, Rechnung, Tarif, Reklamation, Rückerstattung, Ersatzlieferung, " +
  "Buchung, Stornierung, Reservierung, Mietwagen, Kaution, Vollkasko.";

export async function POST(request) {
  let groqApiKey;
  try {
    groqApiKey = getGroqApiKey();
  } catch (err) {
    return Response.json({ error: err.message }, { status: 500 });
  }

  const formData = await request.formData();
  const audio = formData.get("audio");

  if (!(audio instanceof Blob) || audio.size === 0) {
    return Response.json({ error: "No audio supplied" }, { status: 400 });
  }
  if (audio.size > 4 * 1024 * 1024) {
    return Response.json({ error: "audio_too_large" }, { status: 413 });
  }
  const blocked = await guardAiRequest(request, "audio", "transcribe");
  if (blocked) return blocked;
  const type = audio.type || "";
  const ext = type.includes("mp4") ? "mp4" : type.includes("ogg") ? "ogg" : type.includes("wav") ? "wav" : "webm";
  const upstreamForm = new FormData();
  upstreamForm.append("file", audio, `recording.${ext}`);
  upstreamForm.append("model", "whisper-large-v3");
  upstreamForm.append("language", "de");
  upstreamForm.append("prompt", VOCABULARY_PROMPT);

  const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${groqApiKey}` },
    body: upstreamForm,
  });

  if (!res.ok) {
    const groqError = await parseGroqError(res);
    if (groqError.isRateLimited) {
      return Response.json(
        { error: "rate_limited", retryAfterSeconds: groqError.retryAfterSeconds },
        { status: 429 }
      );
    }
    return Response.json(
      { error: "Transcription failed", details: groqError.rawText },
      { status: 502 }
    );
  }

  const data = await res.json();
  return Response.json({ transcript: data.text });
}
