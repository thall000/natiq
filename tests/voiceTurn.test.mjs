import test from 'node:test';
import assert from 'node:assert/strict';
import { TURN, calibratedThreshold, createTurnDetector } from '../lib/voiceTurn.mjs';

function run(detector, start, end, level) {
  for (let t = start; t <= end; t += TURN.sampleMs) {
    const result = detector.sample(t, typeof level === 'function' ? level(t) : level);
    if (result) return { result, t };
  }
  return null;
}
test('calibration resists a loud transient', () => {
  assert.equal(calibratedThreshold([0.004,0.005,0.006,0.005,0.5]), 0.0125);
});
test('a spoken answer hands back automatically after silence', () => {
  const d = createTurnDetector(0, 0.02);
  assert.equal(run(d, 40, 1200, 0.09), null);
  assert.equal(d.hasSpeech, true);
  assert.deepEqual(run(d, 1240, 3000, 0.004), { result:'speech', t:2800 });
  assert.equal(d.check(3500), null);
});
test('a normal mid-sentence pause does not split a turn', () => {
  const d = createTurnDetector(0, 0.02);
  run(d, 40, 1000, 0.08);
  assert.equal(run(d,1040,1800,0.004),null);
  assert.equal(run(d,1840,2600,0.07),null);
  assert.deepEqual(run(d,2640,5000,0.004),{ result:'speech',t:4200 });
});
test('isolated background noise spikes do not keep the recording alive', () => {
  const d = createTurnDetector(0, 0.02);
  run(d,40,1000,0.08);
  const end = run(d,1040,4000,t=>t%400===0?0.2:0.004);
  assert.equal(end.result, 'speech');
  assert.ok(end.t >= 2600 && end.t <= 2920, 'a brief spike may only extend the short grace window');
});
test('silence or quiet mic never leaves an unbounded turn', () => {
  const d = createTurnDetector(0,0.02);
  assert.deepEqual(run(d,40,30000,0.004),{result:'empty',t:TURN.noSpeechMs});
});
test('even continuous loud noise cannot leave recording active forever', () => {
  const d = createTurnDetector(0,0.02);
  assert.deepEqual(run(d,40,61000,0.08),{result:'speech',t:TURN.maxTurnMs});
});
