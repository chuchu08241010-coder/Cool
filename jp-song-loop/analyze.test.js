const test = require('node:test');
const assert = require('node:assert');
const { RATE, extract, frame, compare, describe } = require('./analyze.js');

test('live frame reads the pitch at the microphone sample rate', () => {
  const tone = Float32Array.from({ length: 8192 }, (_, i) => 0.3 * Math.sin(2 * Math.PI * 220 * i / 48000));
  assert.ok(Math.abs(frame(tone, 48000).pitch - 57) < 0.1);
  assert.ok(Number.isNaN(frame(new Float32Array(8192), 48000).pitch));
});

const NOTES = [60, 62, 64, 65, 67, 65, 64, 62];

// 每个音 0.3 秒、间隔 0.1 秒；late 指定某个音晚多少秒
function sing({ lead = 0.3, transpose = 0, late = {}, slow = 1 } = {}) {
  const out = new Float32Array(Math.round((lead + NOTES.length * 0.4 + 0.8) * RATE * slow));
  NOTES.forEach((note, n) => {
    const hz = 440 * 2 ** ((note + transpose - 69) / 12);
    const from = Math.round((lead + n * 0.4 + (late[n] || 0)) * RATE * slow);
    const length = Math.round(0.3 * RATE * slow);
    for (let i = 0; i < length; i++) {
      const fade = Math.min(1, i / 300, (length - i) / 300);
      const phase = (2 * Math.PI * hz * i) / RATE;
      out[from + i] = fade * (0.3 * Math.sin(phase) + 0.1 * Math.sin(2 * phase));
    }
  });
  return out;
}

const reference = extract(sing());
const run = (options, speed) => compare(reference, extract(sing(options), speed));

test('starting late is reported as delay, not as bad rhythm', () => {
  const result = run({ lead: 1.1 });
  assert.ok(Math.abs(result.delay - 0.8) < 0.05, `delay ${result.delay}`);
  assert.ok(result.rhythm >= 90, `rhythm ${result.rhythm}`);
  assert.ok(result.pitch.good >= 90, `pitch ${result.pitch.good}`);
  assert.strictEqual(result.pitch.offset, 0);
});

test('a dragged note is flagged at its position', () => {
  const result = run({ late: { 4: 0.25 } });
  const off = result.beats.filter((b) => Math.abs(b.off) > 0.15);
  assert.ok(off.length >= 1 && off.every((b) => b.off > 0 && b.at > 1.6 && b.at < 2.5), JSON.stringify(off));
  assert.ok(describe(result).some((line) => line.includes('拖慢')));
});

test('out of tune is measured, an octave lower is accepted', () => {
  const sharp = run({ transpose: 1 });
  assert.ok(Math.abs(sharp.pitch.offset - 1) < 0.2 && sharp.pitch.good < 20, JSON.stringify(sharp.pitch));
  const low = run({ transpose: -12 });
  assert.ok(low.pitch.good >= 90 && low.pitch.octave === -12, JSON.stringify(low.pitch));
});

test('slow-speed practice is compared on the original timeline', () => {
  const result = run({ slow: 1.25 }, 0.8);
  assert.ok(result.rhythm >= 90 && result.pitch.good >= 90, JSON.stringify([result.rhythm, result.pitch]));
});

test('silence is rejected', () => {
  assert.ok(compare(reference, extract(new Float32Array(RATE * 3))).error);
});
