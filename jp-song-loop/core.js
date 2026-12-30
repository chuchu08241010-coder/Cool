// 与界面无关的逻辑：歌词解析、时间换算、备份校验
(function (root) {
  const TAG = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;

  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const round = (n) => Math.round(n * 100) / 100;
  const isRomaji = (s) => /[a-z]/i.test(s) && !/[\u3040-\u30ff\u3400-\u9fff]/.test(s);

  function makeLine(text, start = null, end = null, sub = '') {
    return { id: newId(), text, sub, start, end, status: 0, plays: 0 };
  }

  function formatTime(sec) {
    if (sec === null || sec === undefined) return '';
    const cs = Math.round(Math.max(0, sec) * 100);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(Math.floor(cs / 6000))}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}`;
  }

  // 接受 "01:02.50" 或 "62.5"，空串返回 null，格式错误返回 undefined
  function parseTime(value) {
    const s = String(value).trim();
    if (!s) return null;
    const m = s.match(/^(?:(\d+):)?(\d+(?:\.\d+)?)$/);
    return m ? round(Number(m[1] || 0) * 60 + Number(m[2])) : undefined;
  }

  // LRC：同一时间的多行（原文、罗马音、翻译）合并，罗马音作为主文本；空的时间行表示上一句结束
  function parseLyrics(input) {
    const rows = String(input).replace(/^\uFEFF/, '').split(/\r?\n/);
    const offsetTag = String(input).match(/\[offset:\s*([+-]?\d+)\s*\]/i);
    // LRC 的 offset 单位为毫秒，正值表示歌词提前
    const shift = offsetTag ? -Number(offsetTag[1]) / 1000 : 0;
    const timed = new Map();
    const plain = [];
    let previous = null;

    for (const row of rows) {
      const tags = [...row.matchAll(TAG)];
      const text = row.replace(TAG, '').replace(/<\d+:\d+(?:\.\d+)?>/g, '').trim();
      if (!tags.length) {
        if (text && !/^\[[a-z]+:.*\]$/i.test(text)) plain.push({ text, after: previous });
        continue;
      }
      for (const tag of tags) {
        const sec = round(Math.max(0, Number(tag[1]) * 60 + Number(tag[2].replace(':', '.')) + shift));
        if (!timed.has(sec)) timed.set(sec, []);
        if (text) timed.get(sec).push(text);
        previous = sec;
      }
    }

    // 没有时间标记的句子保持在原来的位置
    const untimed = (after) => plain.filter((p) => p.after === after).map((p) => makeLine(p.text));

    const lines = untimed(null);
    for (const sec of [...timed.keys()].sort((a, b) => a - b)) {
      const texts = [...new Set(timed.get(sec))];
      if (!texts.length) {
        const last = lines.findLast((l) => l.start !== null);
        if (last && last.end === null) last.end = sec;
      } else {
        const main = texts.find(isRomaji) || texts[0];
        lines.push(makeLine(main, sec, null, texts.filter((t) => t !== main).join(' / ')));
      }
      lines.push(...untimed(sec));
    }
    return lines;
  }

  // 第 index 句在音频中的实际播放区间；未打点返回 null
  function lineRange(lines, index, offset, duration) {
    const line = lines[index];
    if (!line || line.start === null) return null;
    const max = Number.isFinite(duration) && duration > 0 ? duration : Infinity;
    let end = line.end;
    if (end === null) {
      const next = lines.slice(index + 1).find((l) => l.start !== null && l.start > line.start);
      end = next ? next.start : max - offset;
    }
    const start = Math.min(max, Math.max(0, line.start + offset));
    return { start, end: Math.min(max, Math.max(start + 0.2, end + offset)) };
  }

  // 重新导入歌词时，按文本保留掌握状态和录音（录音按句子 id 存放）
  function carryOver(oldLines, newLines) {
    const pool = new Map();
    for (const l of oldLines) {
      if (!pool.has(l.text)) pool.set(l.text, []);
      pool.get(l.text).push(l);
    }
    return newLines.map((line) => {
      const old = pool.get(line.text)?.shift();
      if (!old) return line;
      const timed = line.start !== null;
      return {
        ...line,
        id: old.id,
        status: old.status,
        plays: old.plays,
        start: timed ? line.start : old.start,
        end: timed ? line.end : old.end,
      };
    });
  }

  function parseBackup(json) {
    const data = JSON.parse(json);
    if (data?.app !== 'jp-song-loop' || !Array.isArray(data.songs)) throw new Error('不是本工具导出的备份文件');
    const num = (v) => (Number.isFinite(v) ? v : null);
    return data.songs.map((s) => {
      if (typeof s?.id !== 'string' || !s.id || s.id.includes('/') || !Array.isArray(s.lines)) {
        throw new Error('备份文件内容不完整');
      }
      return {
        id: s.id,
        title: String(s.title || '未命名'),
        offset: num(s.offset) ?? 0,
        audioName: String(s.audioName || ''),
        audioSize: num(s.audioSize) ?? 0,
        lastLine: num(s.lastLine) ?? 0,
        updatedAt: num(s.updatedAt) ?? 0,
        lines: s.lines.map((l) => ({
          id: typeof l?.id === 'string' && l.id ? l.id : newId(),
          text: String(l?.text ?? ''),
          sub: String(l?.sub ?? ''),
          start: num(l?.start),
          end: num(l?.end),
          status: [0, 1, 2].includes(l?.status) ? l.status : 0,
          plays: num(l?.plays) ?? 0,
        })),
      };
    });
  }

  // 歌曲包：标记 + 头长度 + JSON 头 + 依次排列的音频文件，供自己的设备之间一次导入
  const PACK_MAGIC = 'JPSONG1\n';

  function buildPack(song, files) {
    const header = new TextEncoder().encode(JSON.stringify({
      song,
      files: files.map(({ key, blob }) => ({ key, type: blob.type, size: blob.size })),
    }));
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, header.length, true);
    return new Blob([PACK_MAGIC, length, header, ...files.map((f) => f.blob)]);
  }

  async function parsePack(pack) {
    const broken = new Error('歌曲包不完整，请重新传一次');
    if ((await pack.slice(0, 8).text()) !== PACK_MAGIC) throw new Error('不是歌曲包');
    let at = 12;
    const size = new DataView(await pack.slice(8, at).arrayBuffer()).getUint32(0, true);
    const header = JSON.parse(await pack.slice(at, at + size).text());
    at += size;
    const [song] = parseBackup(JSON.stringify({ app: 'jp-song-loop', songs: [header.song] }));
    const files = {};
    for (const file of header.files) {
      files[file.key] = pack.slice(at, at + file.size, file.type);
      at += file.size;
    }
    if (at !== pack.size || !files.audio) throw broken;
    return { song, audio: files.audio, vocals: files.vocals ?? null };
  }

  const api = { newId, round, makeLine, formatTime, parseTime, parseLyrics, lineRange, carryOver, parseBackup, PACK_MAGIC, buildPack, parsePack };
  if (typeof module !== 'undefined') module.exports = api;
  else root.Core = api;
})(this);
