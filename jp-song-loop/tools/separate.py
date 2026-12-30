"""从带伴奏的歌曲里分离人声，供复读工具做节奏和音准对比。

用法: python separate.py 歌曲.mp4 [输出.wav]
依赖: pip install torch torchaudio demucs av soundfile
"""
import sys
from pathlib import Path

import av
import numpy as np
import soundfile
import torch
from demucs.apply import apply_model
from demucs.pretrained import get_model


def read_audio(path, rate):
    resampler = av.AudioResampler(format="fltp", layout="stereo", rate=rate)
    chunks = []
    with av.open(str(path)) as container:
        for frame in container.decode(audio=0):
            chunks += [f.to_ndarray() for f in resampler.resample(frame)]
    chunks += [f.to_ndarray() for f in resampler.resample(None)]
    return torch.from_numpy(np.concatenate(chunks, axis=1))


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    source = Path(sys.argv[1])
    target = Path(sys.argv[2]) if len(sys.argv) > 2 else source.with_name(f"{source.stem}-人声.wav")

    model = get_model("htdemucs")
    model.eval()
    audio = read_audio(source, model.samplerate)
    mean, std = audio.mean(), audio.std()
    device = "cuda" if torch.cuda.is_available() else "cpu"
    with torch.no_grad():
        stems = apply_model(model, ((audio - mean) / std)[None], device=device, progress=True)[0]
    vocals = stems[model.sources.index("vocals")] * std + mean

    # 分析只需要 16 kHz 单声道，文件小，方便传到手机
    mono = av.AudioFrame.from_ndarray(
        vocals.mean(0, keepdim=True).clamp(-1, 1).numpy().astype(np.float32), format="fltp", layout="mono"
    )
    mono.sample_rate = model.samplerate
    resampler = av.AudioResampler(format="flt", layout="mono", rate=16000)
    out = [f.to_ndarray()[0] for f in resampler.resample(mono) + resampler.resample(None)]
    soundfile.write(target, np.concatenate(out), 16000, subtype="PCM_16")
    print(f"已保存 {target}")


if __name__ == "__main__":
    main()
