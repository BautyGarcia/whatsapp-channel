#!/usr/bin/env python3
"""Transcribe a `whatsapp-channel meeting` recording.

Reads <dir>/mic.wav, <dir>/other.wav and <dir>/meta.json written by
meeting-recorder, puts both tracks on one timeline, finds speech with Silero
VAD and transcribes each speech segment with Voxtral (MLX). Timestamps come
from the VAD, never from the model. Writes a JSON file with raw segments; the
Node side does echo removal, interleaving and the Markdown.

Progress goes to stdout as JSON lines; download progress bars go to stderr.
"""

from __future__ import annotations

import argparse
import json
import os
import resource
import shutil
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np
import soundfile as sf
import soxr

SR = 16000
WINDOW = 512  # Silero v5 window at 16 kHz (32 ms)
CONTEXT = 64
SILERO_URL = "https://github.com/snakers4/silero-vad/raw/v5.1.2/src/silero_vad/data/silero_vad.onnx"


def event(kind: str, **fields) -> None:
    print(json.dumps({"type": kind, **fields}, ensure_ascii=False), flush=True)


# ---------------------------------------------------------------- audio


def load_track(directory: Path, meta: dict, name: str) -> tuple[np.ndarray, float]:
    """Returns 16 kHz mono float32 audio and the host-clock time of its first sample."""
    info = meta.get(name) or {}
    path = directory / (info.get("file") or f"{name}.wav")
    if not path.exists():
        return np.zeros(0, dtype=np.float32), 0.0
    audio, rate = sf.read(str(path), dtype="float32", always_2d=True)
    audio = audio.mean(axis=1)
    # Correct clock drift between devices: resample from the rate actually
    # measured against the host clock when it differs noticeably.
    measured = float(info.get("measuredSampleRate") or rate)
    if rate > 0 and abs(measured - rate) / rate > 50e-6:
        rate = measured
    if abs(rate - SR) > 1e-6 and audio.size:
        audio = soxr.resample(audio, rate, SR, quality="HQ").astype(np.float32)
    first = info.get("firstSampleHostSeconds")
    return audio, float(first) if isinstance(first, (int, float)) else 0.0


def align(tracks: dict[str, tuple[np.ndarray, float]]) -> dict[str, np.ndarray]:
    starts = [t for (a, t) in tracks.values() if a.size and t > 0]
    zero = min(starts) if starts else 0.0
    out = {}
    for name, (audio, first) in tracks.items():
        pad = int(round((first - zero) * SR)) if first > 0 else 0
        out[name] = np.concatenate([np.zeros(pad, dtype=np.float32), audio]) if pad > 0 else audio
    length = max((a.size for a in out.values()), default=0)
    return {k: np.pad(v, (0, length - v.size)) for k, v in out.items()}


def rms_db(audio: np.ndarray) -> float:
    if audio.size == 0:
        return -120.0
    value = float(np.sqrt(np.mean(np.square(audio, dtype=np.float64))))
    return round(20 * np.log10(value), 1) if value > 0 else -120.0


# ---------------------------------------------------------------- VAD


def silero_model(cache: Path):
    import onnxruntime as ort

    path = cache / "silero_vad.onnx"
    if not path.exists():
        cache.mkdir(parents=True, exist_ok=True)
        event("progress", stage="download_vad")
        tmp = path.with_suffix(".part")
        urllib.request.urlretrieve(SILERO_URL, tmp)
        tmp.rename(path)
    options = ort.SessionOptions()
    options.inter_op_num_threads = 1
    options.intra_op_num_threads = 1
    return ort.InferenceSession(str(path), providers=["CPUExecutionProvider"], sess_options=options)


def speech_probs(session, audio: np.ndarray) -> np.ndarray:
    state = np.zeros((2, 1, 128), dtype=np.float32)
    context = np.zeros((1, CONTEXT), dtype=np.float32)
    sr = np.array(SR, dtype=np.int64)
    n = audio.size // WINDOW
    probs = np.zeros(n, dtype=np.float32)
    for i in range(n):
        chunk = audio[i * WINDOW:(i + 1) * WINDOW][None, :]
        x = np.concatenate([context, chunk], axis=1)
        out, state = session.run(None, {"input": x, "state": state, "sr": sr})
        context = x[:, -CONTEXT:]
        probs[i] = float(out[0][0])
    return probs


def window_db(audio: np.ndarray) -> np.ndarray:
    n = audio.size // WINDOW
    frames = audio[: n * WINDOW].reshape(n, WINDOW).astype(np.float64)
    power = np.mean(frames * frames, axis=1)
    return 10 * np.log10(np.maximum(power, 1e-12))


def gate_echo(mic_probs: np.ndarray, mic: np.ndarray, other: np.ndarray, other_probs: np.ndarray,
              margin_db: float = 10.0) -> tuple[np.ndarray, int]:
    """Silence mic windows that are only far-end audio leaking from the speakers.

    When the far side is talking and the mic picks it up much quieter than the
    other track has it, the mic window is echo, not the user. Someone talking
    into their own mic is louder there than the leak, so double talk survives.
    """
    n = min(mic_probs.size, other_probs.size)
    mic_db, other_db = window_db(mic)[:n], window_db(other)[:n]
    # Smooth over ~200 ms so syllable gaps don't flip the decision.
    kernel = np.ones(7) / 7
    mic_s = np.convolve(mic_db, kernel, mode="same")
    other_s = np.convolve(other_db, kernel, mode="same")
    echo = (other_probs[:n] >= 0.5) & (other_s - mic_s >= margin_db)
    gated = mic_probs.copy()
    gated[:n][echo] = 0.0
    return gated, int(echo.sum())


def segments_from_probs(probs: np.ndarray, threshold=0.5, min_speech=0.25, min_silence=0.5,
                        pad=0.15, merge_gap=0.6, max_len=30.0) -> list[tuple[float, float]]:
    step = WINDOW / SR
    neg = max(threshold - 0.15, 0.01)
    raw: list[list[float]] = []
    start = None
    silence_since = None
    for i, p in enumerate(probs):
        t = i * step
        if start is None:
            if p >= threshold:
                start, silence_since = t, None
        else:
            if p < neg:
                if silence_since is None:
                    silence_since = t
                elif t - silence_since >= min_silence:
                    raw.append([start, silence_since])
                    start, silence_since = None, None
            else:
                silence_since = None
    if start is not None:
        raw.append([start, len(probs) * step])
    raw = [s for s in raw if s[1] - s[0] >= min_speech]
    total = len(probs) * step
    padded = [[max(0.0, s - pad), min(total, e + pad)] for s, e in raw]
    merged: list[list[float]] = []
    for s, e in padded:
        if merged and s - merged[-1][1] <= merge_gap and e - merged[-1][0] <= max_len:
            merged[-1][1] = e
        else:
            merged.append([s, e])
    out: list[tuple[float, float]] = []
    for s, e in merged:
        out.extend(split_long(probs, s, e, max_len, step))
    return [(round(s, 2), round(e, 2)) for s, e in out]


def split_long(probs, start, end, max_len, step):
    if end - start <= max_len:
        return [(start, end)]
    # Cut at the quietest VAD window in the second half of the allowed span.
    lo = int((start + max_len * 0.5) / step)
    hi = int((start + max_len) / step)
    window = probs[lo:hi]
    cut = (lo + int(np.argmin(window))) * step if window.size else start + max_len
    return [(start, cut)] + split_long(probs, cut, end, max_len, step)


# ---------------------------------------------------------------- model


def ensure_weights(repo: str) -> str:
    if os.path.isdir(repo):
        return repo
    from huggingface_hub import HfApi, snapshot_download

    try:
        local = snapshot_download(repo, local_files_only=True)
        if any(Path(local).glob("*.safetensors")):
            return local
    except Exception:
        pass
    try:
        info = HfApi().model_info(repo, files_metadata=True)
        need = sum((s.size or 0) for s in info.siblings or [])
    except Exception:
        need = 0
    cache = Path(os.environ.get("HF_HOME", Path.home() / ".cache" / "huggingface"))
    cache.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(cache).free
    if need and free < need + 1_000_000_000:
        event("error", code="disk_space", message=(
            f"Downloading {repo} needs about {need / 1e9:.1f} GB and only {free / 1e9:.1f} GB are free. "
            "Free some disk space, or use `--model mini` (about 3 GB)."))
        sys.exit(3)
    event("progress", stage="download_model", repo=repo, bytes=need)
    return snapshot_download(repo)


def peak_memory() -> dict:
    import mlx.core as mx

    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss  # bytes on macOS
    get_peak = getattr(mx, "get_peak_memory", None) or mx.metal.get_peak_memory
    return {"peakRssBytes": int(rss), "peakMlxBytes": int(get_peak())}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--model", default="MarkusKaemmerer/Voxtral-Small-24B-2507-4bit-dense-encoder")
    parser.add_argument("--language", default="es")
    parser.add_argument("--cache", default=str(Path.home() / ".claude-whatsapp" / "models"))
    parser.add_argument("--max-segment", type=float, default=30.0)
    parser.add_argument("--vad-only", action="store_true")
    parser.add_argument("--no-echo-gate", action="store_true")
    args = parser.parse_args()

    directory = Path(args.dir)
    meta_path = directory / "meta.json"
    meta = json.loads(meta_path.read_text()) if meta_path.exists() else {}

    started = time.time()
    tracks = align({name: load_track(directory, meta, name) for name in ("mic", "other")})
    duration = max((a.size for a in tracks.values()), default=0) / SR
    event("progress", stage="vad", duration=round(duration, 1))

    session = silero_model(Path(args.cache))
    probs = {name: speech_probs(session, audio) for name, audio in tracks.items() if audio.size and np.any(audio)}
    if "mic" in probs and "other" in probs and not args.no_echo_gate:
        probs["mic"], gated = gate_echo(probs["mic"], tracks["mic"], tracks["other"], probs["other"])
        stats_echo = round(gated * WINDOW / SR, 2)
    else:
        stats_echo = 0.0
    found = []
    for name, p in probs.items():
        for s, e in segments_from_probs(p, max_len=args.max_segment):
            a, b = int(s * SR), int(e * SR)
            found.append({"track": name, "start": s, "end": e,
                          "rms": {k: rms_db(v[a:b]) for k, v in tracks.items()}})
    found.sort(key=lambda x: (x["start"], x["track"]))
    vad_seconds = time.time() - started
    event("progress", stage="vad_done", segments=len(found))

    stats = {"audioSeconds": round(duration, 2), "vadSeconds": round(vad_seconds, 2), "echoGatedSeconds": stats_echo}
    if not args.vad_only and found:
        import mlx.core as mx
        from mlx_voxtral import VoxtralProcessor, load_voxtral_model

        mx.set_cache_limit(2 * 1024 ** 3)
        local = ensure_weights(args.model)
        event("progress", stage="load_model", repo=args.model)
        t0 = time.time()
        model, _ = load_voxtral_model(local, dtype=mx.bfloat16)
        processor = VoxtralProcessor.from_pretrained(local)
        stats["loadSeconds"] = round(time.time() - t0, 2)
        t0 = time.time()
        for i, seg in enumerate(found):
            event("progress", stage="transcribe", done=i, total=len(found))
            a, b = int(seg["start"] * SR), int(seg["end"] * SR)
            clip = tracks[seg["track"]][a:b]
            if clip.size < SR * 0.3:
                seg["text"] = ""
                continue
            inputs = processor.apply_transcrition_request(audio=clip, language=args.language, sampling_rate=SR)
            output = model.generate(input_ids=inputs.input_ids, input_features=inputs.input_features,
                                    max_new_tokens=600, temperature=0.0, repetition_penalty=1.0)
            seg["text"] = processor.decode(output[0, inputs.input_ids.shape[1]:], skip_special_tokens=True).strip()
            mx.clear_cache()
        stats["transcribeSeconds"] = round(time.time() - t0, 2)
        stats.update(peak_memory())
        event("progress", stage="transcribe", done=len(found), total=len(found))

    result = {
        "version": 1,
        "model": None if args.vad_only else args.model,
        "language": args.language,
        "durationSeconds": round(duration, 2),
        "startedAt": meta.get("startedAt"),
        "devices": {k: (meta.get(k) or {}).get("device") for k in ("mic", "other")},
        "segments": [s for s in found if args.vad_only or s.get("text")],
        "stats": stats,
    }
    Path(args.out).write_text(json.dumps(result, ensure_ascii=False, indent=2))
    event("done", out=args.out, segments=len(result["segments"]), stats=stats)


if __name__ == "__main__":
    main()
