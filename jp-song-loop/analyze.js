// 跟读分析：提取音量和音高，把录音对齐到原唱，评估节奏和音准
(function (root) {
  const RATE = 16000;
  const HOP = 0.01;
  const WINDOW = 640;
  const MIN_LAG = 16; // 1000 Hz
  const MAX_LAG = 229; // 70 Hz
  const BAND = 60; // 整体对齐后，单处最多快慢 0.6 秒
  const ON_BEAT = 0.12;

  const median = (values) => {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[sorted.length >> 1];
  };
  // 半音差折算到 [-6, 6)，忽略八度
  const fold = (semitones) => ((((semitones + 6) % 12) + 12) % 12) - 6;

  // YIN 基频检测，返回 MIDI 音高，听不出音高时返回 NaN
  function pitchAt(x, from, diff) {
    let sum = 0;
    diff[0] = 1;
    for (let lag = 1; lag <= MAX_LAG; lag++) {
      let d = 0;
      for (let i = 0; i < WINDOW; i++) {
        const delta = x[from + i] - x[from + i + lag];
        d += delta * delta;
      }
      sum += d;
      diff[lag] = sum ? (d * lag) / sum : 1;
    }
    for (let lag = MIN_LAG; lag < MAX_LAG; lag++) {
      if (diff[lag] >= 0.2) continue;
      while (lag + 1 < MAX_LAG && diff[lag + 1] < diff[lag]) lag++;
      const a = diff[lag - 1];
      const b = diff[lag];
      const c = diff[lag + 1];
      const curve = a - 2 * b + c;
      const exact = lag + (curve ? (a - c) / (2 * curve) : 0);
      return 69 + 12 * Math.log2(RATE / exact / 440);
    }
    return NaN;
  }

  // speed 是录音时的播放速度：慢速跟读的录音按比例压回原速时间轴
  function extract(samples, speed = 1) {
    const step = (RATE * HOP) / speed;
    const count = Math.max(0, Math.floor(samples.length / step));
    const padded = new Float32Array(samples.length + WINDOW + MAX_LAG);
    padded.set(samples, (WINDOW + MAX_LAG) >> 1);
    const energy = new Float32Array(count);
    const high = new Float32Array(count); // 高频能量，用来发现辅音
    const diff = new Float32Array(MAX_LAG + 1);
    for (let n = 0; n < count; n++) {
      const from = Math.round(n * step) + (MAX_LAG >> 1);
      let power = 0;
      let edge = 0;
      for (let i = 0; i < WINDOW; i++) {
        const v = padded[from + i];
        power += v * v;
        edge += (v - padded[from + i - 1]) ** 2;
      }
      energy[n] = 10 * Math.log10(power / WINDOW + 1e-10);
      high[n] = 10 * Math.log10(edge / WINDOW + 1e-10);
    }
    const loudest = (a) => a.reduce((m, v) => Math.max(m, v), -100);
    const normalize = (a, top) => Array.from(a, (e) => Math.min(1, Math.max(0, (e - top + 40) / 40)));
    const peak = loudest(energy);
    const floor = Math.max(-55, peak - 30);
    const active = Array.from(energy, (e) => e > floor);
    const raw = active.map((on, n) => (on ? pitchAt(padded, Math.round(n * step), diff) : NaN));
    // 中值滤波去掉偶发的八度跳变
    const pitch = raw.map((p, n) => {
      if (Number.isNaN(p)) return p;
      return median(raw.slice(Math.max(0, n - 3), n + 4).filter((v) => !Number.isNaN(v)));
    });
    const envelope = normalize(energy, peak);
    return { peak, envelope, consonant: normalize(high, loudest(high)), active, pitch };
  }

  // 实时显示用：取麦克风缓冲区末尾一帧的响度和音高
  function frame(samples, inputRate) {
    const ratio = inputRate / RATE;
    const x = new Float32Array(WINDOW + MAX_LAG);
    const from = samples.length - x.length * ratio;
    for (let i = 0; i < x.length; i++) {
      const at = from + i * ratio;
      const j = Math.floor(at);
      x[i] = samples[j] + ((samples[j + 1] ?? samples[j]) - samples[j]) * (at - j);
    }
    let power = 0;
    for (let i = 0; i < WINDOW; i++) power += x[i] * x[i];
    const db = 10 * Math.log10(power / WINDOW + 1e-10);
    return { db, pitch: db > -50 ? pitchAt(x, 0, new Float32Array(MAX_LAG + 1)) : NaN };
  }

  // 整体延迟（开口早晚、设备延迟）：两条音量包络归一化相关性最高的位移
  function bestShift(ref, user) {
    const n = ref.length;
    const mr = ref.reduce((s, v) => s + v, 0) / n;
    const spread = Math.sqrt(ref.reduce((s, v) => s + (v - mr) ** 2, 0)) || 1;
    let best = 0;
    let bestScore = -Infinity;
    for (let shift = -Math.floor(n * 0.4); shift < user.length - n * 0.6; shift++) {
      let dot = 0;
      let sum = 0;
      let squares = 0;
      for (let i = 0; i < n; i++) {
        const u = user[i + shift] ?? 0;
        dot += (ref[i] - mr) * u;
        sum += u;
        squares += u * u;
      }
      const variance = squares - (sum * sum) / n;
      const score = (variance > 1e-6 ? dot / (spread * Math.sqrt(variance)) : 0) - Math.abs(shift) * 1e-5;
      if (score > bestScore) { bestScore = score; best = shift; }
    }
    return best;
  }

  // 带状 DTW：返回原唱每一帧对应的录音帧
  function align(ref, user, shift) {
    const n = ref.envelope.length;
    const width = BAND * 2 + 1;
    const keyRef = median(ref.pitch.filter((p) => !Number.isNaN(p)));
    const keyUser = median(user.pitch.filter((p) => !Number.isNaN(p)));
    const rise = (f, i) => (f.envelope[i] ?? 0) - (f.envelope[i - 3] ?? 0);
    const cost = (i, j) => {
      if (j < 0 || j >= user.envelope.length) return 1.5;
      const a = ref.pitch[i] - keyRef;
      const b = user.pitch[j] - keyUser;
      let tone = 0;
      if (!Number.isNaN(a) && !Number.isNaN(b)) tone = Math.min(3, Math.abs(fold(a - b))) / 3;
      else if (Number.isNaN(a) !== Number.isNaN(b)) tone = 0.3;
      return Math.abs(ref.envelope[i] - user.envelope[j]) + Math.abs(rise(ref, i) - rise(user, j)) + tone;
    };
    const total = new Float64Array(n * width).fill(Infinity);
    const back = new Uint8Array(n * width);
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < width; k++) {
        const at = i * width + k;
        const c = cost(i, i + shift + k - BAND);
        if (i === 0) { total[at] = c; continue; }
        // 0: 同步前进；1: 原唱前进而录音不动；2: 录音前进而原唱不动
        let value = total[at - width];
        let from = 0;
        if (k + 1 < width && total[at - width + 1] + 0.15 < value) { value = total[at - width + 1] + 0.15; from = 1; }
        if (k > 0 && total[at - 1] + 0.15 < value) { value = total[at - 1] + 0.15; from = 2; }
        total[at] = value + c;
        back[at] = from;
      }
    }
    let k = BAND;
    for (let c = 0; c < width; c++) {
      if (total[(n - 1) * width + c] < total[(n - 1) * width + k]) k = c;
    }
    const map = new Array(n);
    for (let i = n - 1; i >= 0;) {
      map[i] ??= i + shift + k - BAND;
      const from = back[i * width + k];
      if (from === 2) k--;
      else {
        if (from === 1) k++;
        i--;
      }
    }
    return map;
  }

  // 音节起点：开始出声、音量突然变大或换音
  function onsets(f) {
    const found = [];
    for (let i = 0; i < f.envelope.length; i++) {
      if (!f.active[i] || (found.length && i - found.at(-1) < 18)) continue;
      const started = !f.active[i - 1];
      const louder = f.envelope[i] - (f.envelope[i - 4] ?? 0) > 0.15 || f.consonant[i] - (f.consonant[i - 4] ?? 0) > 0.25;
      const changed = Math.abs(f.pitch[i + 2] - f.pitch[i - 3]) > 0.8;
      if (started || louder || changed) found.push(i);
    }
    return found;
  }

  function compare(ref, user) {
    if (!ref.active.some(Boolean)) return { error: '这一段原唱没有声音' };
    if (user.peak < -50 || user.active.filter(Boolean).length < 20) return { error: '录音里几乎没有声音，请靠近麦克风重录' };
    const shift = bestShift(ref.envelope, user.envelope);
    const map = align(ref, user, shift);
    const voicedFrames = ref.active.map((on, i) => (on ? i : -1)).filter((i) => i >= 0);
    const delay = Math.round(median(voicedFrames.map((i) => map[i] - i)));
    const covered = voicedFrames.filter((i) => user.active[map[i]]).length / voicedFrames.length;

    const beats = onsets(ref).map((i) => ({ at: i * HOP, off: (map[i] - i - delay) * HOP, sung: !!(user.active[map[i]] || user.active[map[i] + 5]) }));
    const sung = beats.filter((b) => b.sung);
    // 字头太少时（长音、连唱）百分比没有意义
    const rhythm = beats.length >= 4
      ? Math.round((100 * sung.filter((b) => Math.abs(b.off) <= ON_BEAT + 1e-9).length) / beats.length)
      : null;

    const pairs = [];
    for (let i = 0; i < ref.pitch.length; i++) {
      const diff = user.pitch[map[i]] - ref.pitch[i];
      if (!Number.isNaN(diff)) pairs.push(diff);
    }
    let pitch = null;
    if (pairs.length >= 30) {
      const octave = 12 * Math.round(median(pairs) / 12);
      const errors = pairs.map(fold);
      const share = (limit) => Math.round((100 * errors.filter((e) => Math.abs(e) <= limit).length) / errors.length);
      pitch = { good: share(0.5), near: share(1), offset: Math.round(median(errors) * 10) / 10, octave };
    }

    return { delay: delay * HOP, covered: Math.round(covered * 100), rhythm, beats, pitch };
  }

  // 把评估结果写成几句话
  function describe(result) {
    if (result.error) return [result.error];
    const lines = [result.rhythm === null
      ? '节奏：这一句连音多、字头太少，不打分，请对照波形'
      : `节奏：${result.rhythm}% 的字头踩在原唱 ±${ON_BEAT} 秒内`];
    const worst = result.beats
      .filter((b) => b.sung && Math.abs(b.off) > ON_BEAT + 1e-9)
      .sort((a, b) => Math.abs(b.off) - Math.abs(a.off))
      .slice(0, 3)
      .sort((a, b) => a.at - b.at);
    if (worst.length) {
      lines.push(worst.map((b) => `第 ${b.at.toFixed(1)} 秒${b.off > 0 ? '拖慢' : '抢快'} ${Math.abs(b.off).toFixed(2)} 秒`).join('，'));
    }
    if (result.covered < 80) lines.push(`原唱有声的部分你只唱到了 ${result.covered}%`);
    if (!result.pitch) {
      lines.push('音准：可识别的音高太少，无法判断');
    } else {
      const { good, near, offset } = result.pitch;
      lines.push(`音准：${good}% 偏差在半个半音内，${near}% 在一个半音内`);
      if (Math.abs(offset) >= 0.4) lines.push(`整体偏${offset > 0 ? '高' : '低'}约 ${Math.abs(offset)} 个半音`);
    }
    return lines;
  }

  const api = { RATE, HOP, ON_BEAT, extract, frame, compare, describe };
  if (typeof module !== 'undefined') module.exports = api;
  else root.Analyze = api;
})(this);
