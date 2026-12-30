const $ = (id) => document.getElementById(id);
const audio = $('audio');
const recAudio = new Audio();
const STATUS = ['未练', '在练', '掌握'];

let db;
let songs = [];
let song = null;
let selected = 0;
let recordings = new Set();
let marking = false;
let marked = null; // 打点时最近标记过开头的句子
let recorder = null;
let openingMic = false;

// ---------- 存储 ----------

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('jp-song-loop', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('songs', { keyPath: 'id' });
      req.result.createObjectStore('audio');
      req.result.createObjectStore('recordings');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(store, mode, action) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = action(t.objectStore(store));
    t.oncomplete = () => resolve(req.result);
    t.onerror = t.onabort = () => reject(t.error);
  });
}

const dbGet = (store, key) => tx(store, 'readonly', (s) => s.get(key));
const dbPut = (store, value, key) => tx(store, 'readwrite', (s) => s.put(value, key));
const dbDelete = (store, key) => tx(store, 'readwrite', (s) => s.delete(key));
const recKey = (lineId) => `${song.id}/${lineId}`;
const songRange = (id) => IDBKeyRange.bound(`${id}/`, `${id}/\uffff`);

function save() {
  if (!song) return Promise.resolve();
  song.updatedAt = Date.now();
  song.lastLine = selected;
  return dbPut('songs', song).catch((e) => say(`保存失败：${e.message}`));
}

// ---------- 播放引擎：任何新操作都先 stop() ----------

let session = 0;
let cancelStep = null;

function stop() {
  session++;
  cancelStep?.();
  audio.pause();
  recAudio.pause();
  $('playBtn').textContent = '▶ 循环';
}

function playSegment(element, start, end) {
  return new Promise((resolve) => {
    let frame;
    let finished = false;
    const done = (ok) => {
      // pause() 会让未完成的 play() 稍后报错，不能让它影响下一次播放
      if (finished) return;
      finished = true;
      cancelAnimationFrame(frame);
      element.removeEventListener('timeupdate', check);
      element.removeEventListener('ended', ended);
      cancelStep = null;
      element.pause();
      resolve(ok);
    };
    const check = () => { if (element.currentTime >= end()) done(true); };
    const ended = () => done(true);
    // timeupdate 间隔较大，前台时用逐帧检查提高精度
    const tick = () => { frame = requestAnimationFrame(tick); check(); };
    cancelStep = () => done(false);
    if (start !== null) element.currentTime = start;
    element.addEventListener('timeupdate', check);
    element.addEventListener('ended', ended);
    element.play().then(() => { if (!finished) tick(); }).catch((e) => {
      if (!finished && e.name !== 'AbortError') say(`无法播放：${e.message}`);
      done(false);
    });
  });
}

function wait(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { cancelStep = null; resolve(true); }, ms);
    cancelStep = () => { clearTimeout(timer); cancelStep = null; resolve(false); };
  });
}

const currentRange = () => Core.lineRange(song.lines, selected, song.offset, audio.duration);

function checkPlayable() {
  if (!song) return false;
  if (!audio.src) return say('请先选择音频文件');
  if (!currentRange()) return say('这一句还没有时间，请先打点');
  return true;
}

// 区间每次重新读取，循环中微调会立即生效
function playLine() {
  const range = currentRange();
  audio.playbackRate = Number($('rate').value);
  return playSegment(audio, range.start, () => currentRange()?.end ?? range.end);
}

async function loopLine() {
  stop();
  if (!checkPlayable()) return;
  const mine = session;
  const line = song.lines[selected];
  $('playBtn').textContent = '■ 停止';
  for (let n = 1; ; n++) {
    const count = Number($('count').value);
    say(`第 ${n} 遍${count ? ` / ${count}` : ''}`);
    if (!(await playLine()) || mine !== session) return;
    line.plays++;
    if (line.status === 0) line.status = 1;
    save();
    renderLines();
    if (count && n >= count) break;
    if (!(await wait(Number($('gap').value) * 1000)) || mine !== session) return;
  }
  stop();
  say('本句循环完成');
}

async function playRecording(compare) {
  stop();
  if (!song?.lines[selected]) return;
  const lineId = song.lines[selected].id;
  if (!recordings.has(lineId)) return say('这一句还没有录音');
  if (compare && !checkPlayable()) return;
  const mine = session;
  const blob = await dbGet('recordings', recKey(lineId));
  if (!blob || mine !== session) return;
  URL.revokeObjectURL(recAudio.src);
  recAudio.src = URL.createObjectURL(blob);
  $('playBtn').textContent = '■ 停止';
  const count = compare ? Number($('count').value) : 1;
  for (let n = 1; !count || n <= count; n++) {
    if (compare) {
      say(`原唱（第 ${n} 组）`);
      if (!(await playLine()) || mine !== session) return;
      if (!(await wait(400)) || mine !== session) return;
    }
    say('你的录音');
    recAudio.currentTime = 0;
    if (!(await playSegment(recAudio, null, () => Infinity)) || mine !== session) return;
    if (compare && (!(await wait(800)) || mine !== session)) return;
  }
  stop();
  say('');
}

// ---------- 录音 ----------

async function toggleRecord() {
  if (recorder) return recorder.stop();
  if (openingMic || !song?.lines[selected]) return;
  stop();
  if (!navigator.mediaDevices?.getUserMedia) return say('当前打开方式不能录音，需要 HTTPS 网址或在电脑上打开');
  openingMic = true;
  const key = recKey(song.lines[selected].id);
  const lineId = song.lines[selected].id;
  const songId = song.id;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = [];
    stop(); // 等待麦克风授权时可能又开始了播放
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (e) => chunks.push(e.data);
    recorder.onstop = async () => {
      const type = recorder.mimeType;
      recorder = null;
      stream.getTracks().forEach((t) => t.stop());
      $('recordBtn').textContent = '● 录音';
      $('recordBtn').classList.remove('recording');
      await dbPut('recordings', new Blob(chunks, { type }), key);
      if (song?.id === songId) recordings.add(lineId);
      renderLines();
      say('录音已保存，可点“对比”');
    };
    recorder.start();
    $('recordBtn').textContent = '■ 结束录音';
    $('recordBtn').classList.add('recording');
    say('正在录音…');
  } catch (e) {
    recorder = null;
    say(`无法录音：${e.message}`);
  } finally {
    openingMic = false;
  }
}

function stopRecording() {
  if (recorder?.state === 'recording') recorder.stop();
}

// ---------- 打点 ----------

function setMarking(on) {
  if (on && (!song?.lines.length || !audio.src)) return say('请先导入歌词并选择音频');
  stop();
  stopRecording();
  marking = on;
  marked = null;
  $('markBar').hidden = !on;
  $('practiceBar').hidden = on;
  $('markMode').classList.toggle('active', on);
  if (!on) return say('');
  const previous = song.lines[selected - 1];
  audio.currentTime = previous?.start != null ? Math.max(0, previous.start + song.offset) : 0;
  audio.playbackRate = Number($('rate').value);
  audio.play().catch((e) => say(`无法播放：${e.message}`));
  say('听到高亮句开唱时，点“标记下一句开始”（电脑按回车）');
}

function markStart() {
  const line = song.lines[selected];
  line.start = Core.round(audio.currentTime - song.offset);
  line.end = null;
  marked = line;
  if (selected < song.lines.length - 1) {
    selected++;
  } else {
    say('已标记到最后一句，点“完成”结束');
  }
  save();
  renderLines();
}

function markEnd() {
  if (!marked) return say('请先标记开始');
  const end = Core.round(audio.currentTime - song.offset);
  if (end <= marked.start) return say('结束时间要晚于开始时间');
  marked.end = end;
  save();
  renderLines();
}

function tune(field, step) {
  if (!song?.lines.length) return;
  if (field === 'offset') {
    if (step === null) {
      const { start } = song.lines[selected];
      if (!audio.src) return say('请先选择音频文件');
      if (start === null) return say('这一句还没有时间，请先打点');
      song.offset = Core.round(audio.currentTime - start);
    } else {
      song.offset = Core.round(song.offset + step);
    }
  } else {
    const line = song.lines[selected];
    const range = currentRange();
    if (step === null) {
      if (!audio.src) return say('请先选择音频文件');
      line[field] = Core.round(audio.currentTime - song.offset);
    } else {
      if (!range) return say('这一句还没有时间，请先打点');
      // 结尾为“自动”时，从当前实际结尾开始调整
      const base = line[field] ?? range[field] - song.offset;
      if (!Number.isFinite(base)) return say('请先选择音频文件');
      line[field] = Core.round(base + step);
    }
    if (line.start !== null && line.end !== null && line.end <= line.start) line.end = null;
  }
  save();
  renderLines();
}

// ---------- 界面 ----------

function say(message) {
  $('status').textContent = message;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderSongs() {
  $('songSelect').replaceChildren(...songs.map((s) => new Option(s.title, s.id)));
  if (song) $('songSelect').value = song.id;
  $('songSelect').hidden = !songs.length;
  $('songTools').hidden = $('controls').hidden = $('audio').hidden = !song;
  $('empty').hidden = !!song;
}

function renderLines() {
  const lines = song?.lines ?? [];
  $('lines').replaceChildren(...lines.map((line, index) => {
    const item = el('li', index === selected ? 'selected' : '');
    const body = el('div', 'body');
    body.append(el('div', 'text', line.text));
    if (line.sub) body.append(el('div', 'sub', line.sub));
    const time = line.start === null ? '未打点' : Core.formatTime(line.start);
    const extra = `${line.plays ? ` · 练过 ${line.plays} 遍` : ''}${recordings.has(line.id) ? ' · 有录音' : ''}`;
    body.append(el('div', 'meta', time + extra));

    const status = el('button', `status-${line.status}`, STATUS[line.status]);
    status.onclick = (e) => {
      e.stopPropagation();
      line.status = (line.status + 1) % STATUS.length;
      save();
      renderLines();
    };
    const edit = el('button', '', '编辑');
    edit.onclick = (e) => { e.stopPropagation(); editLine(index); };

    item.append(body, status, edit);
    item.onclick = () => selectLine(index, true);
    return item;
  }));
  const mastered = lines.filter((l) => l.status === 2).length;
  $('progress').textContent = song ? `掌握 ${mastered} / ${lines.length}` : '';
  $('offsetValue').textContent = song?.offset ?? 0;
}

function scrollToSelected() {
  $('lines').children[selected]?.scrollIntoView({ block: 'nearest' });
}

function selectLine(index, play) {
  if (!song?.lines[index]) return;
  const changed = index !== selected;
  selected = index;
  stopRecording();
  if (changed) save();
  renderLines();
  scrollToSelected();
  if (play && !marking) loopLine();
}

async function openSong(id) {
  if (marking) setMarking(false);
  stop();
  stopRecording();
  song = songs.find((s) => s.id === id) ?? null;
  selected = song ? Math.min(Math.max(0, song.lastLine), Math.max(0, song.lines.length - 1)) : 0;
  recordings = new Set();
  URL.revokeObjectURL(audio.src);
  audio.removeAttribute('src');
  audio.load();
  say('');
  renderSongs();
  renderLines();
  if (!song) return;
  localStorage.setItem('lastSong', song.id);
  const [blob, keys] = await Promise.all([
    dbGet('audio', song.id),
    tx('recordings', 'readonly', (s) => s.getAllKeys(songRange(id))),
  ]);
  if (song?.id !== id) return;
  recordings = new Set(keys.map((k) => k.slice(id.length + 1)));
  if (blob) audio.src = URL.createObjectURL(blob);
  else say(song.audioName ? `请选择音频文件：${song.audioName}` : '请选择音频文件');
  renderLines();
  scrollToSelected();
}

function ask(dialog) {
  stop();
  stopRecording();
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true });
  });
}

async function editSongLyrics(isNew) {
  if (marking) setMarking(false);
  $('lyricsTitle').value = isNew ? '' : song.title;
  $('lyricsText').value = isNew ? '' : song.lines
    .flatMap((l) => {
      const tag = l.start === null ? '' : `[${Core.formatTime(l.start)}]`;
      const rows = [tag + l.text];
      // 纯文本里没有时间标记，无法区分原文和罗马音，只写主文本
      if (tag && l.sub) rows.push(tag + l.sub);
      if (tag && l.end !== null) rows.push(`[${Core.formatTime(l.end)}]`);
      return rows;
    })
    .join('\n');
  const original = $('lyricsText').value;
  if ((await ask($('lyricsDialog'))) !== 'ok') return;

  const title = $('lyricsTitle').value.trim() || '未命名';
  const text = $('lyricsText').value;
  if (isNew) {
    const lines = Core.parseLyrics(text);
    if (!lines.length) return say('没有识别到歌词');
    const created = { id: Core.newId(), title, lines, offset: 0, audioName: '', audioSize: 0, lastLine: 0, updatedAt: Date.now() };
    await dbPut('songs', created);
    songs.push(created);
    await openSong(created.id);
    return;
  }
  song.title = title;
  if (text !== original) {
    const lines = Core.parseLyrics(text);
    if (!lines.length) return say('没有识别到歌词，未修改');
    const byText = new Map(song.lines.map((l) => [l.text, l.sub]));
    song.lines = Core.carryOver(song.lines, lines).map((l) => ({ ...l, sub: l.sub || (l.start === null ? '' : byText.get(l.text)) || '' }));
    selected = Math.min(selected, song.lines.length - 1);
  }
  await save();
  renderSongs();
  renderLines();
}

async function editLine(index) {
  if (marking) setMarking(false);
  const line = song.lines[index];
  $('lineText').value = line.text;
  $('lineSub').value = line.sub;
  $('lineStart').value = Core.formatTime(line.start);
  $('lineEnd').value = Core.formatTime(line.end);
  const action = await ask($('lineDialog'));
  if (action === 'cancel') return;
  selected = index;
  if (action === 'delete') {
    if (!confirm('删除这一句？')) return;
    song.lines.splice(index, 1);
    await dbDelete('recordings', recKey(line.id));
    selected = Math.max(0, Math.min(index, song.lines.length - 1));
  } else {
    const start = Core.parseTime($('lineStart').value);
    const end = Core.parseTime($('lineEnd').value);
    if (start === undefined || end === undefined) return say('时间格式应为 分:秒，例如 01:02.50，本次未保存');
    if (start !== null && end !== null && end <= start) return say('结束时间要晚于开始时间，本次未保存');
    Object.assign(line, { text: $('lineText').value.trim(), sub: $('lineSub').value.trim(), start, end });
    if (action === 'insert') {
      song.lines.splice(index + 1, 0, Core.makeLine('（新句子）'));
      selected = index + 1;
    }
  }
  await save();
  renderLines();
}

async function chooseAudio(file) {
  if (!file || !song) return;
  const target = song;
  if (/\.ncm$/i.test(file.name)) return say('.ncm 是加密格式，无法播放');
  if (target.audioSize && target.audioSize !== file.size &&
      !confirm(`这个文件和之前用的“${target.audioName}”不一样，时间可能对不上。仍然使用？`)) return;
  if (marking) setMarking(false);
  stop();
  URL.revokeObjectURL(audio.src);
  audio.src = URL.createObjectURL(file);
  target.audioName = file.name;
  target.audioSize = file.size;
  try {
    await dbPut('audio', file, target.id);
    navigator.storage?.persist?.();
    say('音频已保存');
  } catch (e) {
    say(`音频可以播放，但没能保存（空间不足？）：${e.message}`);
  }
  await save();
}

async function deleteSong() {
  if (!confirm(`删除“${song.title}”及其音频、录音和进度？`)) return;
  const { id } = song;
  stop();
  stopRecording();
  await Promise.all([
    dbDelete('songs', id),
    dbDelete('audio', id),
    dbDelete('recordings', songRange(id)),
  ]);
  songs = songs.filter((s) => s.id !== id);
  await openSong(songs[0]?.id);
}

function exportBackup() {
  if (!songs.length) return;
  const data = { app: 'jp-song-loop', version: 1, songs };
  const link = el('a', '');
  link.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  link.download = `日语歌进度-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}

async function importBackup(file) {
  if (!file) return;
  try {
    const incoming = Core.parseBackup(await file.text());
    let imported = 0;
    for (const item of incoming) {
      const local = songs.find((s) => s.id === item.id);
      if (local && local.updatedAt > item.updatedAt &&
          !confirm(`本机的“${local.title}”比备份更新，仍用备份覆盖？`)) continue;
      await dbPut('songs', item);
      if (local) songs[songs.indexOf(local)] = item;
      else songs.push(item);
      imported++;
    }
    await openSong(song?.id ?? songs[0]?.id);
    say(`已导入 ${imported} 首。音频和录音不在备份里`);
  } catch (e) {
    say(`导入失败：${e.message}`);
  }
}

// ---------- 事件 ----------

function onFile(id, handler) {
  $(id).onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    await handler(file);
  };
}

$('songSelect').onchange = (e) => openSong(e.target.value);
$('newSong').onclick = () => editSongLyrics(true);
$('editLyrics').onclick = () => editSongLyrics(false);
$('deleteSong').onclick = deleteSong;
$('exportBtn').onclick = exportBackup;
$('markMode').onclick = () => setMarking(!marking);
$('markDone').onclick = () => setMarking(false);
$('markStart').onclick = markStart;
$('markEnd').onclick = markEnd;
$('playBtn').onclick = () => ($('playBtn').textContent.startsWith('■') ? (stop(), say('')) : (stopRecording(), loopLine()));
$('recordBtn').onclick = toggleRecord;
$('playRecBtn').onclick = () => { stopRecording(); playRecording(false); };
$('compareBtn').onclick = () => { stopRecording(); playRecording(true); };
$('rate').onchange = () => { audio.playbackRate = Number($('rate').value); };
document.querySelectorAll('[data-tune]').forEach((button) => {
  button.onclick = () => tune(button.dataset.tune, button.dataset.step ? Number(button.dataset.step) : null);
});
onFile('audioFile', chooseAudio);
onFile('importFile', importBackup);
onFile('lyricsFile', async (file) => {
  if (!file) return;
  $('lyricsText').value = await file.text();
  if (!$('lyricsTitle').value) $('lyricsTitle').value = file.name.replace(/\.[^.]+$/, '');
});

for (const id of ['count', 'gap', 'rate']) {
  $(id).value = localStorage.getItem(id) ?? { count: '0', gap: '1', rate: '1' }[id];
  $(id).addEventListener('change', () => localStorage.setItem(id, $(id).value));
}

document.addEventListener('keydown', (e) => {
  if (!song || document.querySelector('dialog[open]') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (['INPUT', 'SELECT', 'TEXTAREA', 'AUDIO'].includes(e.target.tagName)) return;
  if (marking) {
    if (e.key === 'Enter' && !e.repeat) { e.preventDefault(); markStart(); }
    return;
  }
  const actions = {
    ' ': () => $('playBtn').click(),
    ArrowUp: () => selectLine(selected - 1, true),
    ArrowDown: () => selectLine(selected + 1, true),
    r: toggleRecord,
    c: () => $('compareBtn').click(),
  };
  if (actions[e.key]) {
    e.preventDefault();
    if (!e.repeat) actions[e.key]();
  }
});

async function init() {
  db = await openDb();
  songs = await tx('songs', 'readonly', (s) => s.getAll());
  const last = localStorage.getItem('lastSong');
  await openSong(songs.some((s) => s.id === last) ? last : songs[0]?.id);
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js');
  }
}

init().catch((e) => say(`启动失败：${e.message}`));
