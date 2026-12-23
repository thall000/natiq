// DOM-free turn timing, shared by the recorder and regression tests.
// Ignore isolated noise spikes; require sustained voice activity before extending a turn.
export const TURN = Object.freeze({
  calibrationMs: 500,
  sampleMs: 40,
  silenceMs: 1600,
  speechWindowMs: 320,
  minVoicedMs: 160,
  noSpeechMs: 25000,
  maxTurnMs: 60000,
});

export function calibratedThreshold(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  // A robust low percentile, rather than the mean, avoids calibrating to a cough
  // or the start of the user's answer. Still require signal above ambient noise.
  const baseline = sorted[Math.floor(sorted.length * 0.25)] ?? 0;
  return Math.min(0.08, Math.max(0.012, baseline * 2.5));
}

export function createTurnDetector(startMs, threshold) {
  let window = [];
  let lastSample = startMs;
  let lastVoice = null;
  let ended = false;
  function check(now) {
    if (ended) return null;
    let result = null;
    if (lastVoice !== null && now - lastVoice >= TURN.silenceMs) result = 'speech';
    else if (now - startMs >= TURN.maxTurnMs) result = lastVoice === null ? 'empty' : 'speech';
    else if (lastVoice === null && now - startMs >= TURN.noSpeechMs) result = 'empty';
    if (result) ended = true;
    return result;
  }
  return {
    get hasSpeech() { return lastVoice !== null; },
    sample(now, rms) {
      if (ended) return null;
      const delta = Math.min(TURN.sampleMs * 2, Math.max(0, now - lastSample));
      lastSample = now;
      const above = rms > threshold;
      if (above) window.push({ now, delta });
      window = window.filter(point => now - point.now <= TURN.speechWindowMs);
      if (above && window.reduce((sum, point) => sum + point.delta, 0) >= TURN.minVoicedMs) {
        lastVoice = now;
      }
      return check(now);
    },
    check,
  };
}
