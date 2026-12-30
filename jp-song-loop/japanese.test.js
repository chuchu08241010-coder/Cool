const test = require('node:test');
const assert = require('node:assert');
const { ruby, needsRuby, kanaToRomaji, toRomaji, searchQuery } = require('./japanese.js');

test('readings go on kanji only', () => {
  assert.strictEqual(ruby('幸せ', 'シアワセ'), '幸(しあわ)せ');
  assert.strictEqual(ruby('お祝い', 'オイワイ'), 'お祝(いわ)い');
  assert.strictEqual(ruby('取り出す', 'トリダス'), '取(と)り出(だ)す');
  assert.strictEqual(ruby('今日', 'キョウ'), '今日(きょう)');
  assert.strictEqual(ruby('ナイフ', 'ナイフ'), 'ナイフ');
  assert.ok(needsRuby('君の名は') && !needsRuby('君(きみ)の名(な)は') && !needsRuby('你的名字'));
});

test('kana to syllabic romaji', () => {
  assert.strictEqual(kanaToRomaji('しょうがっこう'), 'sho u ga kko u');
  assert.strictEqual(kanaToRomaji('パーティー'), 'pa a ti i');
  assert.strictEqual(kanaToRomaji('まっちゃ'), 'ma tcha');
});

test('particles use pronunciation, other words are kept', () => {
  const token = (surface_form, reading, pos = '名詞', pronunciation = reading) => ({ surface_form, reading, pos, pronunciation });
  const tokens = [token('君', 'キミ'), token('は', 'ハ', '助詞', 'ワ'), token(' ', undefined, '記号'), token('Cool', undefined), token('。', '。', '記号')];
  assert.strictEqual(toRomaji(tokens), 'ki mi wa Cool');
});

test('NetEase share text becomes a search query', () => {
  assert.strictEqual(searchQuery('分享櫻坂46的单曲《Cool (5th Single)》: https://163cn.tv/x (来自@网易云音乐)'), '櫻坂46 Cool');
  assert.strictEqual(searchQuery(' Lemon '), 'Lemon');
});
