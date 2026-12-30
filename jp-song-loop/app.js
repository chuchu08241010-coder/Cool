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
let analyzeAfter = false;
let audioBlob = null;
let reference = null; // 当前歌曲解码后的分析用音频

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
  const saved = await dbGet('recordings', recKey(lineId));
  if (!saved || mine !== session) return;
  const blob = saved.blob ?? saved; // 旧版本直接保存 Blob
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
  if (recorder) {
    stop();
    analyzeAfter = true;
    return recorder.stop();
  }
  if (openingMic || !song?.lines[selected]) return;
  stop();
  const shadow = $('shadow').checked;
  if (shadow && !checkPlayable()) return;
  if (!navigator.mediaDevices?.getUserMedia) return say('当前打开方式不能录音，需要 HTTPS 网址或在电脑上打开');
  openingMic = true;
  const key = recKey(song.lines[selected].id);
  const lineId = song.lines[selected].id;
  const songId = song.id;
  try {
    // 浏览器的降噪和增益会改变歌声，影响分析
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const chunks = [];
    const rate = Number($('rate').value);
    analyzeAfter = false;
    say('准备中…');
    const prepared = await prepareLive();
    if (song?.lines[selected]?.id !== lineId) {
      stream.getTracks().forEach((t) => t.stop());
      return say('');
    }
    stop(); // 等待麦克风授权时可能又开始了播放
    recorder = new MediaRecorder(stream);
    const stopLive = startLive(stream, prepared, rate, shadow);
    recorder.ondataavailable = (e) => chunks.push(e.data);
    recorder.onstop = async () => {
      const type = recorder.mimeType;
      recorder = null;
      stopLive();
      stream.getTracks().forEach((t) => t.stop());
      $('recordBtn').textContent = '● 录音';
      $('recordBtn').classList.remove('recording');
      const wanted = analyzeAfter;
      await dbPut('recordings', { blob: new Blob(chunks, { type }), rate }, key);
      if (song?.id === songId) recordings.add(lineId);
      renderLines();
      say('录音已保存，可点“对比”');
      if (wanted && song?.lines[selected]?.id === lineId) await showAnalysis();
    };
    recorder.start();
    $('recordBtn').textContent = '■ 结束录音';
    $('recordBtn').classList.add('recording');
    say('正在录音…');
    if (shadow) recordAlong(recorder);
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

// 跟唱：原唱放完一遍后自动结束录音
async function recordAlong(current) {
  const mine = session;
  if (!(await playLine()) || mine !== session) return;
  if (!(await wait(800)) || mine !== session || recorder !== current) return;
  analyzeAfter = true;
  current.stop();
}

// ---------- 实时显示 ----------

// 原音频读不出来时返回 null，照常录音
async function prepareLive() {
  if (!(audio.duration > 0)) return null;
  try {
    const source = await loadReference();
    const range = currentRange();
    const ref = Analyze.extract(source.samples.subarray(
      Math.round(range.start * Analyze.RATE), Math.round(range.end * Analyze.RATE)));
    if (!source.clean) ref.pitch = ref.pitch.map(() => NaN);
    return { range, ref };
  } catch {
    return null;
  }
}

// 原唱这一句作底图，麦克风的波形和音高随进度叠上去；返回停止函数
function startLive(stream, prepared, rate, shadow) {
  const context = new AudioContext();
  context.resume();
  const analyser = context.createAnalyser();
  analyser.fftSize = 8192;
  context.createMediaStreamSource(stream).connect(analyser);
  const buffer = new Float32Array(analyser.fftSize);

  const canvas = $('live');
  canvas.hidden = false;
  // 画面占了位置，别把正在唱的歌词挤出去
  document.querySelector('#lines li.selected')?.scrollIntoView({ block: 'nearest' });
  const scale = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  canvas.width = width * scale;
  canvas.height = height * scale;
  const g = canvas.getContext('2d');
  g.scale(scale, scale);

  const range = prepared?.range;
  const duration = (range ? range.end - range.start : 10) + 1;
  const x = (t) => (t / duration) * width;
  const notes = (prepared?.ref.pitch.filter((p) => !Number.isNaN(p)) ?? []).sort((a, b) => a - b);
  const middle = notes[notes.length >> 1];
  const low = notes.length ? notes[0] - 3 : 45;
  const high = notes.length ? notes.at(-1) + 3 : 81;
  const y = (p) => height - 4 - ((Math.min(high, Math.max(low, p)) - low) / (high - low)) * (height * 0.56);
  const wave = (t, level, step) => {
    const h = level * height * 0.17;
    g.fillRect(x(t), height * 0.2 - h, Math.max(2, x(step)), h * 2);
  };
  const dot = (t, pitch, thickness) => {
    if (!Number.isNaN(pitch)) g.fillRect(x(t), y(pitch) - thickness / 2, 3, thickness);
  };

  const points = [];
  let peak = -30;
  const started = performance.now();
  let request;
  const draw = () => {
    let t = (performance.now() - started) / 1000 * rate;
    // 跟唱时以原唱的播放位置为准
    if (shadow && range) t = audio.paused ? -1 : audio.currentTime - range.start;
    if (t >= 0 && t <= duration) {
      analyser.getFloatTimeDomainData(buffer);
      const { db, pitch } = Analyze.frame(buffer, context.sampleRate);
      peak = Math.max(peak, db);
      // 男声唱女声歌等情况，折到原唱的八度再画
      const octave = notes.length ? 12 * Math.round((pitch - middle) / 12) : 0;
      points.push({ t, level: Math.max(0, (db - peak + 40) / 40), pitch: pitch - octave });
    }

    g.clearRect(0, 0, width, height);
    g.fillStyle = 'rgba(110,168,255,.45)';
    prepared?.ref.envelope.forEach((level, i) => wave(i * Analyze.HOP, level, Analyze.HOP));
    prepared?.ref.pitch.forEach((p, i) => dot(i * Analyze.HOP, p, 9));
    g.fillStyle = '#ffa94d';
    points.forEach((point, i) => {
      g.globalAlpha = 0.6;
      wave(point.t, point.level, (points[i + 1]?.t ?? point.t) - point.t);
      g.globalAlpha = 1;
      dot(point.t, point.pitch, 4);
    });
    g.fillStyle = '#fff';
    if (points.length) g.fillRect(x(points.at(-1).t), 0, 1, height);
    request = requestAnimationFrame(draw);
  };
  draw();

  return () => {
    cancelAnimationFrame(request);
    context.close();
    canvas.hidden = true;
  };
}

// ---------- 分析 ----------

async function decode(blob) {
  const context = new OfflineAudioContext(1, 1, Analyze.RATE);
  const buffer = await context.decodeAudioData(await blob.arrayBuffer());
  const mono = new Float32Array(buffer.length);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < mono.length; i++) mono[i] += data[i] / buffer.numberOfChannels;
  }
  return mono;
}

// 有人声音轨时用它做参考，否则用带伴奏的原音频
async function loadReference() {
  const id = song.id;
  if (reference?.id !== id) {
    const vocals = await dbGet('audio', `${id}/vocals`);
    reference = { id, clean: !!vocals, samples: await decode(vocals ?? audioBlob) };
  }
  return reference;
}

async function showAnalysis() {
  if (document.querySelector('dialog[open]') || !checkPlayable()) return;
  const line = song.lines[selected];
  if (!recordings.has(line.id)) return say('这一句还没有录音');
  stop();
  say('分析中…');
  try {
    const saved = await dbGet('recordings', recKey(line.id));
    const source = await loadReference();
    const range = currentRange();
    const refSamples = source.samples.subarray(Math.round(range.start * Analyze.RATE), Math.round(range.end * Analyze.RATE));
    const mySamples = await decode(saved.blob ?? saved);
    const rate = saved.rate ?? 1;
    await new Promise((resolve) => setTimeout(resolve, 30)); // 先让提示显示出来
    const ref = Analyze.extract(refSamples);
    const me = Analyze.extract(mySamples, rate);
    const result = Analyze.compare(ref, me);
    if (song?.lines[selected] !== line || document.querySelector('dialog[open]')) return say('');
    const notes = source.clean
      ? Analyze.describe(result)
      : ['当前参考音频带伴奏，无法可靠判断节奏和音准，只显示波形。请先导入人声音轨'];
    // 带伴奏时不显示音高和字头标记，避免误导
    if (!source.clean) {
      ref.pitch = ref.pitch.map(() => NaN);
      result.beats = [];
    }
    $('verdict').replaceChildren(...notes.map((text) => el('li', '', text)));
    $('analysisDialog').returnValue = '';
    $('analysisDialog').showModal();
    drawChart({ refSamples, mySamples, rate, ref, me, result });
    say('');
  } catch (e) {
    say(`分析失败：${e.message}`);
  }
}

function drawChart({ refSamples, mySamples, rate, ref, me, result }) {
  const canvas = $('chart');
  const scale = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  canvas.width = width * scale;
  canvas.height = height * scale;
  const g = canvas.getContext('2d');
  g.scale(scale, scale);

  const duration = refSamples.length / Analyze.RATE;
  const delay = result.delay ?? 0;
  const middle = height * 0.22;
  const top = height * 0.46;
  const x = (t) => (t / duration) * width;

  // 录音只按整体延迟平移，局部的快慢保留在图上
  // 原唱画实心，录音只画轮廓，重合时两者都看得见
  const wave = (samples, color, offset, speed, outline) => {
    const loudest = samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0.01);
    g.fillStyle = color;
    for (let px = 0; px < width; px++) {
      const from = Math.round((((px / width) * duration + offset) * Analyze.RATE) / speed);
      const to = Math.round(((((px + 1) / width) * duration + offset) * Analyze.RATE) / speed);
      let peak = 0;
      for (let i = Math.max(0, from); i < Math.min(samples.length, to); i++) peak = Math.max(peak, Math.abs(samples[i]));
      const h = (peak / loudest) * height * 0.2;
      if (outline) {
        g.fillRect(px, middle - h - 1, 1, 2);
        g.fillRect(px, middle + h - 1, 1, 2);
      } else {
        g.fillRect(px, middle - h, 1, h * 2);
      }
    }
  };
  wave(refSamples, 'rgba(110,168,255,.7)', 0, 1, false);
  wave(mySamples, '#ffa94d', delay, rate, true);

  const notes = ref.pitch.filter((p) => !Number.isNaN(p)).sort((a, b) => a - b);
  if (notes.length) {
    const low = notes[Math.floor(notes.length * 0.02)] - 3;
    const high = notes[Math.floor(notes.length * 0.98)] + 3;
    const y = (p) => height - 4 - ((Math.min(high, Math.max(low, p)) - low) / (high - low)) * (height - 8 - top);
    const curve = (pitch, color, shift, octave, thickness) => {
      g.fillStyle = color;
      for (let i = 0; i < ref.pitch.length; i++) {
        const p = pitch[i + shift] - octave;
        if (!Number.isNaN(p)) g.fillRect(x(i * Analyze.HOP), y(p) - thickness / 2, Math.max(2, x(Analyze.HOP)), thickness);
      }
    };
    curve(ref.pitch, 'rgba(110,168,255,.65)', 0, 0, 9);
    curve(me.pitch, '#ffa94d', Math.round(delay / Analyze.HOP), result.pitch?.octave ?? 0, 3);
  }

  for (const beat of result.beats ?? []) {
    const late = Math.abs(beat.off) > Analyze.ON_BEAT + 1e-9;
    g.fillStyle = !beat.sung ? '#777' : late ? '#ff6b6b' : '#7ee2a0';
    g.fillRect(x(beat.at), height * 0.43, 2, height * 0.05);
    // 红色横线指向实际唱出的位置
    if (beat.sung && late) g.fillRect(x(beat.at + Math.min(0, beat.off)), height * 0.455, x(Math.abs(beat.off)), 2);
  }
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
  audioBlob = null;
  reference = null;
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
  audioBlob = blob ?? null;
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
  audioBlob = file;
  reference = null;
  // 换了音频，旧的人声音轨时间对不上
  if (target.audioSize && target.audioSize !== file.size) await dbDelete('audio', `${target.id}/vocals`);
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

async function chooseVocals(file) {
  if (!file || !song) return;
  const target = song;
  if (!audio.src) return say('请先选择这首歌的音频文件');
  stop();
  say('读取人声音轨…');
  try {
    const samples = await decode(file);
    const seconds = samples.length / Analyze.RATE;
    if (Math.abs(seconds - audio.duration) > 1 &&
        !confirm('人声音轨和原音频长度不一样，时间可能对不上。仍然使用？')) return say('');
    await dbPut('audio', file, `${target.id}/vocals`);
    reference = { id: target.id, clean: true, samples };
    say('人声音轨已保存，之后的分析用它做参考');
  } catch (e) {
    say(`无法读取人声音轨：${e.message}`);
  }
}

async function deleteSong() {
  if (!confirm(`删除“${song.title}”及其音频、录音和进度？`)) return;
  const { id } = song;
  stop();
  stopRecording();
  await Promise.all([
    dbDelete('songs', id),
    dbDelete('audio', id),
    dbDelete('audio', songRange(id)),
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

async function importPack(file) {
  try {
    say('导入歌曲包…');
    const pack = await Core.parsePack(file);
    const { id } = pack.song;
    await dbPut('audio', pack.audio, id);
    if (pack.vocals) await dbPut('audio', pack.vocals, `${id}/vocals`);
    // 已经有这首歌时保留本机的进度和时间微调，只补音频
    if (!songs.some((s) => s.id === id)) {
      await dbPut('songs', pack.song);
      songs.push(pack.song);
    }
    navigator.storage?.persist?.();
    await openSong(id);
    say('歌曲包已导入');
  } catch (e) {
    say(`导入失败：${e.message}`);
  }
}

async function importBackup(file) {
  if (!file) return;
  say(`读取 ${file.name}（${(file.size / 1048576).toFixed(1)} MB）…`);
  try {
    if ((await file.slice(0, 8).text()) === Core.PACK_MAGIC) return await importPack(file);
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

// ---------- 在线歌词和假名 ----------

const KUROMOJI = 'https://cdn.jsdelivr.net/npm/@sglkc/kuromoji@1.1.0';
let tokenizer = null;

// 用到时才下载分词器和词典
function loadTokenizer() {
  tokenizer ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `${KUROMOJI}/build/kuromoji.js`;
    script.integrity = 'sha384-5O2PmkcUpqOPmgOsOEOzZu8dgWZbcWFsL+QKfs+kRLQMYDUQy6ZfU7aogirrgQzA';
    script.crossOrigin = 'anonymous';
    script.onerror = () => reject(new Error('分词器下载失败'));
    script.onload = () => window.kuromoji.builder({ dicPath: `${KUROMOJI}/dict/` })
      .build((error, built) => (error ? reject(new Error('词典下载失败')) : resolve(built)));
    document.head.append(script);
  }).catch((e) => {
    tokenizer = null;
    throw e;
  });
  return tokenizer;
}

// 每行歌词生成两行：罗马音在前（主文本），带读音的原文在后
function convertLyrics(text, tk) {
  return text.split('\n').map((row) => {
    const [, tag, body] = row.match(/^((?:\[[^\]]*\])*)\s*(.*?)\s*$/);
    if (!Japanese.isJapanese(body)) return row;
    const tokens = tk.tokenize(body);
    const marked = tag + Japanese.annotate(tokens);
    return tag ? `${tag}${Japanese.toRomaji(tokens)}\n${marked}` : marked;
  }).join('\n');
}

async function searchLyrics() {
  const query = Japanese.searchQuery($('searchText').value);
  if (!query) return;
  $('searchStatus').textContent = '搜索中…';
  $('searchResults').replaceChildren();
  try {
    const response = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(query)}`);
    if (!response.ok) throw new Error(`歌词库返回 ${response.status}`);
    const found = (await response.json()).filter((r) => r.syncedLyrics || r.plainLyrics)
      .sort((a, b) => Boolean(b.syncedLyrics) - Boolean(a.syncedLyrics)).slice(0, 8);
    $('searchStatus').textContent = found.length ? '选一个版本，时长要和你的音频接近' : '没有搜到，换个写法试试（日文原名更准）';
    $('searchResults').replaceChildren(...found.map((r) => {
      const length = Core.formatTime(r.duration).slice(0, 5);
      const button = el('button', '', `${r.trackName} · ${r.artistName} · ${length}${r.syncedLyrics ? '' : '（无时间戳）'}`);
      button.type = 'button';
      button.onclick = () => pickLyrics(r);
      return button;
    }));
  } catch (e) {
    $('searchStatus').textContent = `搜索失败：${e.message}`;
  }
}

async function pickLyrics(result) {
  const raw = result.syncedLyrics || result.plainLyrics;
  $('lyricsTitle').value ||= result.trackName;
  $('lyricsText').value = raw;
  $('searchResults').replaceChildren();
  $('searchStatus').textContent = '生成假名和罗马音…（首次要下载约 17 MB 词典）';
  try {
    const converted = convertLyrics(raw, await loadTokenizer());
    if ($('lyricsText').value === raw) $('lyricsText').value = converted; // 等待期间手动改过就不覆盖
    $('searchStatus').textContent = '已生成，读音请核对后保存';
  } catch (e) {
    $('searchStatus').textContent = `${e.message}，已填入原文，可以直接保存`;
  }
}

async function annotateSong() {
  if (!song) return;
  const target = song;
  say('标注假名…（首次要下载约 17 MB 词典）');
  try {
    const tk = await loadTokenizer();
    let changed = 0;
    const mark = (s) => s.split(' / ').map((part) => {
      if (!Japanese.needsRuby(part)) return part;
      changed++;
      return Japanese.annotate(tk.tokenize(part));
    }).join(' / ');
    for (const line of target.lines) {
      line.text = mark(line.text);
      line.sub = mark(line.sub);
    }
    if (!changed) return say('没有需要标注的汉字');
    target.updatedAt = Date.now();
    await dbPut('songs', target);
    renderLines();
    say(`已给 ${changed} 处标注假名，读错的可点“编辑”改`);
  } catch (e) {
    say(`标注失败：${e.message}`);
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
$('helpBtn').onclick = () => $('helpDialog').showModal();
$('rubyBtn').onclick = annotateSong;
$('searchBtn').onclick = searchLyrics;
$('searchText').onkeydown = (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  e.preventDefault();
  searchLyrics();
};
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
$('analyzeBtn').onclick = () => { stopRecording(); showAnalysis(); };
$('hearRef').onclick = () => { stop(); if (checkPlayable()) playLine(); };
$('hearMe').onclick = () => playRecording(false);
$('analysisDialog').onclose = () => {
  stop();
  say('');
  if ($('analysisDialog').returnValue === 'retry') toggleRecord();
};
$('shadow').checked = localStorage.getItem('shadow') === '1';
$('shadow').onchange = () => localStorage.setItem('shadow', $('shadow').checked ? '1' : '0');
onFile('vocalsFile', chooseVocals);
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
