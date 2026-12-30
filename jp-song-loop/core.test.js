const test = require('node:test');
const assert = require('node:assert');
const { parseLyrics, parseTime, formatTime, lineRange, carryOver, parseBackup, buildPack, parsePack } = require('./core.js');

test('LRC: merges same-time lines with romaji first, blank tag ends a line', () => {
  const lines = parseLyrics('[ti:x]\n[00:01.00]君の名は\n[00:05.00]\n[00:08.50][00:20.00]la la\n[00:01.00]kimi no na wa');
  assert.deepStrictEqual(
    lines.map((l) => [l.text, l.sub, l.start, l.end]),
    [['kimi no na wa', '君の名は', 1, 5], ['la la', '', 8.5, null], ['la la', '', 20, null]],
  );
});

test('LRC offset tag and plain text', () => {
  assert.strictEqual(parseLyrics('[offset:500]\n[00:10.00]a')[0].start, 9.5);
  assert.deepStrictEqual(parseLyrics('a\n\nb').map((l) => [l.text, l.start]), [['a', null], ['b', null]]);
});

test('partially marked lyrics keep untimed lines in place', () => {
  const lines = parseLyrics('intro\n[00:01.00]a\nb\n[00:04.00]c\nd');
  assert.deepStrictEqual(lines.map((l) => l.text), ['intro', 'a', 'b', 'c', 'd']);
});

test('lineRange uses next start, offset and duration', () => {
  const lines = parseLyrics('[00:01.00]a\n[00:04.00]b');
  assert.deepStrictEqual(lineRange(lines, 0, 0.5, 10), { start: 1.5, end: 4.5 });
  assert.deepStrictEqual(lineRange(lines, 1, 0.5, 10), { start: 4.5, end: 10 });
  assert.strictEqual(lineRange(parseLyrics('a'), 0, 0, 10), null);
});

test('time formatting round-trips and rejects junk', () => {
  assert.strictEqual(formatTime(59.999), '01:00.00');
  assert.strictEqual(parseTime('01:02.50'), 62.5);
  assert.strictEqual(parseTime(''), null);
  assert.strictEqual(parseTime('abc'), undefined);
});

test('re-import keeps progress, and timing when the new text has none', () => {
  const old = parseLyrics('[00:01.00]a\n[00:04.00]b');
  old[1].status = 2;
  const [b, c] = carryOver(old, parseLyrics('b\nc'));
  assert.deepStrictEqual([b.id, b.status, b.start], [old[1].id, 2, 4]);
  assert.strictEqual(c.status, 0);
});

test('song pack round-trips and rejects a truncated file', async () => {
  const song = { id: 'pack-1', title: 'x', lines: parseLyrics('[00:01.00]a') };
  const pack = buildPack(song, [
    { key: 'audio', blob: new Blob(['abc'], { type: 'audio/wav' }) },
    { key: 'vocals', blob: new Blob(['de']) },
  ]);
  const read = await parsePack(pack);
  assert.deepStrictEqual(
    [read.song.lines[0].text, read.audio.type, await read.audio.text(), await read.vocals.text()],
    ['a', 'audio/wav', 'abc', 'de'],
  );
  await assert.rejects(parsePack(pack.slice(0, pack.size - 1)));
});

test('backup validation', () => {
  assert.throws(() => parseBackup('{"songs":[]}'));
  assert.throws(() => parseBackup('{"app":"jp-song-loop","songs":[{"id":"a/b","lines":[]}]}'));
});
