// 把歌词、音频、人声音轨打成一个歌曲包，发到手机后在网页里一次导入。
// 用法：node tools/pack.js 歌词.lrc 音频文件 [人声音轨]
// 歌曲包含版权内容，只在自己的设备间传，不要上传到公开网站。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Core = require('../core.js');

const [lyrics, audio, vocals] = process.argv.slice(2);
if (!audio) {
  console.error('用法：node tools/pack.js 歌词.lrc 音频文件 [人声音轨]');
  process.exit(1);
}

const TYPES = { mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'video/mp4', flac: 'audio/flac', wav: 'audio/wav', ogg: 'audio/ogg' };
const load = (key, file) => ({ key, blob: new Blob([fs.readFileSync(file)], { type: TYPES[path.extname(file).slice(1).toLowerCase()] ?? '' }) });

(async () => {
  const lines = Core.parseLyrics(fs.readFileSync(lyrics, 'utf8'));
  if (!lines.length) throw new Error('没有识别到歌词');
  const title = path.parse(lyrics).name;
  const files = [load('audio', audio)];
  if (vocals) files.push(load('vocals', vocals));
  // 同一首歌重新打包时 id 不变，导入后不会重复
  const id = 'pack-' + crypto.createHash('sha1').update(title).digest('hex').slice(0, 12);
  lines.forEach((line, i) => { line.id = `${id}-${i}`; });
  const song = { id, title, lines, offset: 0, audioName: path.basename(audio), audioSize: files[0].blob.size, lastLine: 0, updatedAt: Date.now() };
  const output = path.join(path.dirname(lyrics), `${title}.jpsong`);
  const pack = Buffer.from(await Core.buildPack(song, files).arrayBuffer());
  fs.writeFileSync(output, pack);
  console.log(`${output}（${(pack.length / 1048576).toFixed(1)} MB，${lines.length} 句）`);
})();
