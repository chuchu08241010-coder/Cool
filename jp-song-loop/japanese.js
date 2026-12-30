// 日语文本处理：汉字标假名、假名转罗马音、识别网易云分享文字。分词由 kuromoji 完成
(function (root) {
  const KANJI = /[\u3400-\u9fff々〆]/;
  const KANA = /[\u3040-\u30ff]/;

  const toHiragana = (s) => s.replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));

  // 只给汉字部分加读音：幸せ + シアワセ → 幸(しあわ)せ
  function ruby(surface, reading) {
    if (!reading || !KANJI.test(surface)) return surface;
    const parts = surface.split(/([\u3400-\u9fff々〆]+)/).filter(Boolean);
    const pattern = parts
      .map((p) => (KANJI.test(p) ? '(.+?)' : toHiragana(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      .join('');
    const found = toHiragana(reading).match(new RegExp(`^${pattern}$`));
    if (!found) return `${surface}(${toHiragana(reading)})`;
    let group = 1;
    return parts.map((p) => (KANJI.test(p) ? `${p}(${found[group++]})` : p)).join('');
  }

  const annotate = (tokens) => tokens.map((t) => ruby(t.surface_form, t.reading)).join('');

  // 只处理还没标过的日语；中文翻译里没有假名
  const needsRuby = (s) => KANJI.test(s) && KANA.test(s) && !/[\u3400-\u9fff々〆]\([ぁ-ゖー]+\)/.test(s);
  const isJapanese = (s) => KANA.test(s) || KANJI.test(s);

  const ROMAJI = {};
  const table = (kana, romaji) => [...kana].forEach((k, i) => { ROMAJI[k] = romaji.split(' ')[i]; });
  table('あいうえおかきくけこさしすせそ', 'a i u e o ka ki ku ke ko sa shi su se so');
  table('たちつてとなにぬねのはひふへほ', 'ta chi tsu te to na ni nu ne no ha hi fu he ho');
  table('まみむめもやゆよらりるれろわをん', 'ma mi mu me mo ya yu yo ra ri ru re ro wa o n');
  table('がぎぐげござじずぜぞだぢづでど', 'ga gi gu ge go za ji zu ze zo da ji zu de do');
  table('ばびぶべぼぱぴぷぺぽゔぁぃぅぇぉゃゅょゎ', 'ba bi bu be bo pa pi pu pe po vu a i u e o ya yu yo wa');

  // 假名按音节拆开，用空格分隔，方便一个音一个音地跟
  function kanaToRomaji(kana) {
    const out = [];
    let double = false;
    for (const c of toHiragana(kana)) {
      const last = out.at(-1);
      if (c === 'っ') double = true;
      else if (c === 'ー') { if (last) out.push(last.at(-1)); }
      else if ('ゃゅょ'.includes(c) && last?.endsWith('i')) {
        const head = last.slice(0, -1);
        out[out.length - 1] = head + (/(sh|ch|j)$/.test(head) ? ROMAJI[c].slice(1) : ROMAJI[c]);
      } else if ('ぁぃぅぇぉ'.includes(c) && last && /[^n][aiueo]$|^u$/.test(last)) {
        out[out.length - 1] = (last === 'u' ? 'w' : last.slice(0, -1)) + ROMAJI[c];
      } else {
        const r = ROMAJI[c] ?? c;
        out.push(double ? (r.startsWith('ch') ? 't' : r[0]) + r : r);
        double = false;
      }
    }
    return out.join(' ');
  }

  function toRomaji(tokens) {
    const words = [];
    let kana = '';
    const flush = () => {
      if (kana) words.push(kanaToRomaji(kana));
      kana = '';
    };
    for (const t of tokens) {
      // 助词 は、へ 按实际发音写
      const reading = (t.pos === '助詞' && t.pronunciation) || t.reading
        || (/^[\u3041-\u30ff]+$/.test(t.surface_form) ? t.surface_form : '');
      if (reading && /^[\u3041-\u30ff]+$/.test(reading)) kana += reading;
      else {
        flush();
        if (/[\p{L}\p{N}'’]/u.test(t.surface_form)) words.push(t.surface_form);
      }
    }
    flush();
    return words.join(' ').replace(/ ?(['’]) ?/g, '$1');
  }

  // 网易云分享文字里取出“歌手 歌名”，其他输入原样返回
  function searchQuery(input) {
    const shared = input.match(/分享(.+?)的(?:单曲|歌曲)《(.+)》/);
    return shared ? `${shared[1]} ${shared[2].replace(/\s*[(（].*$/, '')}` : input.trim();
  }

  const api = { toHiragana, ruby, annotate, needsRuby, isJapanese, kanaToRomaji, toRomaji, searchQuery };
  if (typeof module !== 'undefined') module.exports = api;
  else root.Japanese = api;
})(this);
