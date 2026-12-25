#!/usr/bin/env python3
"""
Standalone local voice setup & OpenAI-compatible ASR + Silero VAD + TTS server.

Mode 2 (no Linger installation required):
  1) One-command setup (zero 2GB PyTorch!):
       python3 scripts/standalone-voice.py --setup
     - Creates ~/.linger-skydive/venv (prefers `uv`, falls back to `python3 -m venv`)
     - Installs `sherpa-onnx`, `numpy`, `soundfile`, and `--no-deps silero-vad`
     - Downloads SenseVoice-Small int8 (`model.int8.onnx` + `tokens.txt`) and
       `silero_vad.onnx` into ~/.linger-skydive/models/

  2) Status check:
       python3 scripts/standalone-voice.py --status

  3) Run local OpenAI-compatible Speech server:
       - `POST /v1/audio/transcriptions` (SenseVoice-Small int8 STT)
       - `POST /v1/audio/vad` (Silero ONNX VAD speech detection)
       - `POST /v1/audio/speech` (`24 kHz mono PCM16` WAV/PCM local TTS)
       ~/.linger-skydive/venv/bin/python scripts/standalone-voice.py --serve --port 18791
"""
import argparse
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import urllib.parse
import urllib.request
import wave
from email.parser import BytesParser
from email.policy import default as email_default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading

DEFAULT_ROOT = Path.home() / ".linger-skydive"
SENSEVOICE_URLS = (
    "https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main",
    "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main",
)
SENSEVOICE_FILES = ("model.int8.onnx", "tokens.txt")
SILERO_VAD_URLS = (
    "https://hf-mirror.com/csukuangfj/silero-vad/resolve/main/silero_vad.onnx",
    "https://huggingface.co/csukuangfj/silero-vad/resolve/main/silero_vad.onnx",
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
)
TTS_SAMPLE_RATE = 24000
SENSEVOICE_SUPPORTED_LANGUAGES = frozenset({"", "auto", "zh", "en", "ja", "ko", "yue"})


def _header_values(headers, name: str) -> list[str]:
    if hasattr(headers, "get_all"):
        vals = headers.get_all(name)
        return list(vals) if vals else []
    target = name.lower()
    out: list[str] = []
    for k, v in headers.items():
        if str(k).lower() == target and v is not None:
            if isinstance(v, (list, tuple)):
                out.extend(str(item) for item in v)
            else:
                out.append(str(v))
    return out


class LocalOriginGuard:
    """Enforces strict loopback Host, Origin, and Sec-Fetch-Site validation."""

    @staticmethod
    def is_valid_loopback_authority(raw_authority: str) -> bool:
        trimmed = raw_authority.strip()
        if not trimmed or any(ch.isspace() for ch in trimmed):
            return False
        if "@" in trimmed or "/" in trimmed or "\\" in trimmed:
            return False
        if trimmed.startswith("["):
            close_idx = trimmed.find("]")
            if close_idx <= 1:
                return False
            host_only = trimmed[: close_idx + 1].lower()
            if host_only != "[::1]":
                return False
            suffix = trimmed[close_idx + 1 :]
            if suffix == "":
                return True
            if not re.fullmatch(r":\d{1,5}", suffix):
                return False
            port = int(suffix[1:])
            return 1 <= port <= 65535

        parts = trimmed.split(":")
        if len(parts) > 2:
            return False
        host_only = parts[0].lower()
        if host_only not in ("127.0.0.1", "localhost"):
            return False
        if len(parts) == 2:
            if not re.fullmatch(r"\d{1,5}", parts[1]):
                return False
            port = int(parts[1])
            if not (1 <= port <= 65535):
                return False
        return True

    @classmethod
    def validate_headers(cls, headers) -> tuple[bool, str]:
        hosts = _header_values(headers, "Host")
        if len(hosts) != 1 or not cls.is_valid_loopback_authority(hosts[0]):
            return False, "forbidden_host"

        origins = _header_values(headers, "Origin")
        if len(origins) > 1:
            return False, "forbidden_origin"
        if len(origins) == 1:
            raw_origin = origins[0].strip()
            if not raw_origin or raw_origin.lower() == "null":
                return False, "forbidden_origin"
            try:
                parsed = urllib.parse.urlsplit(raw_origin)
            except ValueError:
                return False, "forbidden_origin"
            if (
                parsed.scheme.lower() not in ("http", "https")
                or parsed.path != ""
                or parsed.query != ""
                or parsed.fragment != ""
                or parsed.username is not None
                or parsed.password is not None
                or not cls.is_valid_loopback_authority(parsed.netloc)
            ):
                return False, "forbidden_origin"

        sec_sites = _header_values(headers, "Sec-Fetch-Site")
        if len(sec_sites) > 1:
            return False, "forbidden_sec_fetch_site"
        if len(sec_sites) == 1:
            if sec_sites[0].strip().lower() not in ("same-origin", "none"):
                return False, "forbidden_sec_fetch_site"

        return True, ""


def normalize_sensevoice_language(raw_language: str) -> str:
    cleaned = (raw_language or "").strip().lower().replace("_", "-")
    if not cleaned or cleaned == "auto":
        return ""
    if cleaned in SENSEVOICE_SUPPORTED_LANGUAGES:
        return cleaned
    if cleaned.startswith("yue") or cleaned == "zh-hk":
        return "yue"
    if cleaned.startswith("zh") or cleaned.startswith("cmn"):
        return "zh"
    if cleaned.startswith("en"):
        return "en"
    if cleaned.startswith("ja"):
        return "ja"
    if cleaned.startswith("ko"):
        return "ko"
    return ""


def venv_python_path(root: Path) -> Path:
    if os.name == "nt":
        return root / "venv" / "Scripts" / "python.exe"
    return root / "venv" / "bin" / "python"


def model_dir_path(root: Path, explicit_model_dir: str = "") -> Path:
    if explicit_model_dir:
        return Path(explicit_model_dir).expanduser().resolve()
    primary = root / "models" / "sensevoice"
    candidates: list[Path] = []
    env_models_dir = os.environ.get("SKYDIVE_VOICE_MODELS_DIR", "").strip()
    if env_models_dir:
        env_base = Path(env_models_dir).expanduser().resolve()
        candidates.extend(
            (
                env_base,
                env_base / "sensevoice",
                env_base / "sensevoice-small",
            )
        )
    candidates.extend(
        (
            primary,
            Path.home() / ".linger-skydive" / "models" / "sensevoice",
            Path.home() / ".simplexai" / "models" / "sensevoice",
            Path.home() / ".simplexai" / "models" / "speech" / "sensevoice-small",
            Path.home() / ".cache" / "sherpa-onnx" / "sensevoice",
        )
    )
    for cand in candidates:
        if all(
            (cand / f).is_file() and (cand / f).stat().st_size > 0
            for f in SENSEVOICE_FILES
        ):
            return cand
    return primary


def silero_vad_model_path(root: Path) -> Path:
    primary = root / "models" / "silero_vad" / "silero_vad.onnx"
    candidates: list[Path] = []
    env_models_dir = os.environ.get("SKYDIVE_VOICE_MODELS_DIR", "").strip()
    if env_models_dir:
        env_base = Path(env_models_dir).expanduser().resolve()
        candidates.extend(
            (
                env_base / "silero_vad.onnx",
                env_base / "silero_vad" / "silero_vad.onnx",
            )
        )
    candidates.extend(
        (
            primary,
            Path.home() / ".linger-skydive" / "models" / "silero_vad" / "silero_vad.onnx",
            Path.home() / ".simplexai" / "models" / "silero_vad" / "silero_vad.onnx",
            Path.home() / ".cache" / "sherpa-onnx" / "silero_vad.onnx",
        )
    )
    for cand in candidates:
        if cand.is_file() and cand.stat().st_size > 0:
            return cand
    return primary


def has_os_local_tts() -> bool:
    if sys.platform == "darwin":
        return Path("/usr/bin/say").is_file() and Path("/usr/bin/afconvert").is_file()
    if os.name == "nt":
        return shutil.which("powershell") is not None
    return shutil.which("espeak-ng") is not None or shutil.which("espeak") is not None


def check_status(root: Path, explicit_model_dir: str = "") -> dict:
    py = venv_python_path(root)
    mdir = model_dir_path(root, explicit_model_dir)
    vpath = silero_vad_model_path(root)
    venv_ready = py.is_file()
    sherpa_ready = False
    if venv_ready:
        res = subprocess.run(
            [str(py), "-c", "import sherpa_onnx, numpy"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        sherpa_ready = res.returncode == 0
    model_ready = all(
        (mdir / f).is_file() and (mdir / f).stat().st_size > 0 for f in SENSEVOICE_FILES
    )
    vad_ready = vpath.is_file() and vpath.stat().st_size > 0
    tts_ready = has_os_local_tts()
    return {
        "ready": bool(venv_ready and sherpa_ready and model_ready),
        "venvReady": bool(venv_ready and sherpa_ready),
        "modelReady": model_ready,
        "sileroVadReady": vad_ready,
        "sileroVadPath": str(vpath) if vad_ready else "",
        "ttsReady": tts_ready,
        "venvPython": str(py),
        "modelDir": str(mdir),
    }


def download_from_urls(label: str, urls: tuple[str, ...], dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    last_err = None
    for url in urls:
        print(f"[setup-voice] Downloading {label} from {url} ...", flush=True)
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "linger-skydive/0.3"})
            with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as out:
                total = int(resp.headers.get("Content-Length") or 0)
                done = 0
                while True:
                    chunk = resp.read(1024 * 256)
                    if not chunk:
                        break
                    out.write(chunk)
                    done += len(chunk)
                    if total > 0:
                        pct = int(done * 100 / total)
                        print(
                            f"\r[setup-voice] {label}: {pct}% ({done // 1048576}/{total // 1048576} MB)",
                            end="",
                            flush=True,
                        )
            print("", flush=True)
            tmp.replace(dest)
            return
        except Exception as exc:
            last_err = exc
            if tmp.exists():
                tmp.unlink(missing_ok=True)
            print(f"[setup-voice] Mirror failed ({exc}), trying next...", flush=True)
    raise RuntimeError(f"Failed to download {label}: {last_err}")


def download_file(fname: str, dest: Path) -> None:
    urls = tuple(f"{base}/{fname}" for base in SENSEVOICE_URLS)
    download_from_urls(fname, urls, dest)


def run_setup(root: Path) -> dict:
    root.mkdir(parents=True, exist_ok=True)
    venv_dir = root / "venv"
    py = venv_python_path(root)
    uv = shutil.which("uv")

    if not py.is_file():
        print(f"[setup-voice] Creating Python venv at {venv_dir} ...", flush=True)
        if uv:
            subprocess.run([uv, "venv", str(venv_dir)], check=True)
        else:
            subprocess.run([sys.executable, "-m", "venv", str(venv_dir)], check=True)

    print(
        "[setup-voice] Installing sherpa-onnx, numpy, soundfile, silero-vad (no PyTorch)...",
        flush=True,
    )
    if uv:
        subprocess.run(
            [uv, "pip", "install", "--python", str(py), "sherpa-onnx", "numpy", "soundfile"],
            check=True,
        )
        subprocess.run(
            [uv, "pip", "install", "--python", str(py), "--no-deps", "silero-vad"],
            check=True,
        )
    else:
        subprocess.run(
            [str(py), "-m", "pip", "install", "--upgrade", "sherpa-onnx", "numpy", "soundfile"],
            check=True,
        )
        subprocess.run(
            [str(py), "-m", "pip", "install", "--no-deps", "silero-vad"],
            check=True,
        )

    mdir = root / "models" / "sensevoice"
    for fname in SENSEVOICE_FILES:
        target = mdir / fname
        if target.is_file() and target.stat().st_size > 0:
            print(f"[setup-voice] Cached {target}", flush=True)
        else:
            download_file(fname, target)

    vad_target = root / "models" / "silero_vad" / "silero_vad.onnx"
    if vad_target.is_file() and vad_target.stat().st_size > 0:
        print(f"[setup-voice] Cached {vad_target}", flush=True)
    else:
        download_from_urls("silero_vad.onnx", SILERO_VAD_URLS, vad_target)

    status = check_status(root)
    print(json.dumps(status), flush=True)
    return status


def extract_multipart_form(content_type: str, body: bytes) -> tuple[bytes, dict[str, str]]:
    header = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8")
    msg = BytesParser(policy=email_default).parsebytes(header + body)
    file_bytes: bytes | None = None
    fields: dict[str, str] = {}
    if msg.is_multipart():
        for part in msg.iter_parts():
            disp = part.get("Content-Disposition", "")
            name_match = re.search(r'name="([^"]+)"', disp)
            field_name = name_match.group(1) if name_match else ""
            if field_name == "file" or part.get_filename():
                payload = part.get_payload(decode=True)
                if payload and file_bytes is None:
                    file_bytes = payload
            elif field_name:
                raw_val = part.get_payload(decode=True)
                if raw_val is not None:
                    charset = part.get_content_charset() or "utf-8"
                    fields[field_name] = raw_val.decode(charset, errors="replace").strip()
    if file_bytes is not None:
        return file_bytes, fields
    raise ValueError("Missing multipart file field")


def decode_wav_float32_mono(wav_bytes: bytes):
    import numpy as np

    try:
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            channels = max(1, wf.getnchannels())
            sampwidth = wf.getsampwidth()
            sr = wf.getframerate()
            nframes = wf.getnframes()
            raw = wf.readframes(nframes)
        if sampwidth == 2:
            arr = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
        elif sampwidth == 4:
            arr = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483648.0
        elif sampwidth == 1:
            arr = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
        else:
            raise ValueError(f"Unsupported WAV sample width: {sampwidth}")
        if channels > 1:
            arr = arr.reshape(-1, channels).mean(axis=1)
        return arr, sr
    except Exception:
        import soundfile as sf

        samples, sr = sf.read(io.BytesIO(wav_bytes), dtype="float32", always_2d=False)
        if samples.ndim > 1:
            samples = samples.mean(axis=1)
        return samples, sr


def trim_edge_silence_float32(samples, sr: int, rel_thresh: float = 0.04, abs_floor: float = 0.008, pad_ms: int = 25):
    import numpy as np

    if len(samples) == 0:
        return samples
    peak = float(np.max(np.abs(samples)))
    if peak < abs_floor:
        return samples
    thresh = max(abs_floor, min(0.025, peak * rel_thresh))
    idx = np.flatnonzero(np.abs(samples) >= thresh)
    if len(idx) == 0:
        return samples
    pad = max(1, int(sr * pad_ms / 1000))
    start = max(0, int(idx[0]) - pad)
    end = min(len(samples), int(idx[-1]) + pad + 1)
    return samples[start:end]


def resample_float32(samples, src_sr: int, dst_sr: int):
    import numpy as np

    if src_sr == dst_sr or len(samples) == 0:
        return samples.astype(np.float32, copy=False)
    x_old = np.linspace(0.0, 1.0, len(samples), endpoint=False)
    new_len = max(1, int(round(len(samples) * dst_sr / src_sr)))
    x_new = np.linspace(0.0, 1.0, new_len, endpoint=False)
    return np.interp(x_new, x_old, samples).astype(np.float32)


def encode_pcm16_wav_bytes(pcm16_le: bytes, sample_rate: int = TTS_SAMPLE_RATE) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm16_le)
    return buf.getvalue()


def synthesize_local_tts_pcm16_24k(text: str, voice: str = "") -> bytes:
    cleaned = text.strip()
    if not cleaned:
        return b""

    with tempfile.TemporaryDirectory(prefix="skydive-tts-") as tmpdir:
        tmp = Path(tmpdir)
        if sys.platform == "darwin" and Path("/usr/bin/say").is_file():
            aiff_path = tmp / "out.aiff"
            wav_path = tmp / "out.wav"
            say_cmd = ["/usr/bin/say", "-o", str(aiff_path)]
            if voice and re.match(r"^[A-Za-z0-9 _()-]{1,48}$", voice):
                check = subprocess.run(
                    ["/usr/bin/say", "-v", voice, ""],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                if check.returncode == 0:
                    say_cmd.extend(["-v", voice])
            say_cmd.extend(["--", cleaned])
            subprocess.run(say_cmd, check=True, timeout=20)
            subprocess.run(
                [
                    "/usr/bin/afconvert",
                    "-f",
                    "WAVE",
                    "-d",
                    f"LEI16@{TTS_SAMPLE_RATE}",
                    "-c",
                    "1",
                    str(aiff_path),
                    str(wav_path),
                ],
                check=True,
                timeout=15,
            )
            with wave.open(str(wav_path), "rb") as wf:
                return wf.readframes(wf.getnframes())

        if os.name == "nt":
            wav_path = tmp / "out.wav"
            txt_path = tmp / "in.txt"
            txt_path.write_text(cleaned, encoding="utf-8")
            ps_script = (
                "Add-Type -AssemblyName System.Speech; "
                "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
                f"$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo({TTS_SAMPLE_RATE}, "
                "[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, "
                "[System.Speech.AudioFormat.AudioChannel]::Mono); "
                f"$s.SetOutputToWaveFile('{str(wav_path).replace(chr(39), chr(39)*2)}', $fmt); "
                f"$t = Get-Content -LiteralPath '{str(txt_path).replace(chr(39), chr(39)*2)}' -Raw -Encoding UTF8; "
                "$s.Speak($t); $s.Dispose();"
            )
            subprocess.run(
                ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_script],
                check=True,
                timeout=25,
            )
            with wave.open(str(wav_path), "rb") as wf:
                return wf.readframes(wf.getnframes())

        espeak = shutil.which("espeak-ng") or shutil.which("espeak")
        if espeak:
            import numpy as np

            wav_path = tmp / "out.wav"
            subprocess.run([espeak, "-w", str(wav_path), cleaned], check=True, timeout=20)
            samples, sr = decode_wav_float32_mono(wav_path.read_bytes())
            samples_24k = resample_float32(samples, sr, TTS_SAMPLE_RATE)
            clipped = np.clip(np.round(samples_24k * 32767.0), -32768, 32767).astype("<i2")
            return clipped.tobytes()

    raise RuntimeError("No local offline TTS synthesizer available on this host")


def create_silero_vad_detector(sherpa_onnx, vad_model_file: Path):
    vad_cfg = sherpa_onnx.VadModelConfig()
    vad_cfg.silero_vad.model = str(vad_model_file)
    vad_cfg.silero_vad.threshold = 0.5
    vad_cfg.silero_vad.min_silence_duration = 0.25
    vad_cfg.silero_vad.min_speech_duration = 0.15
    vad_cfg.sample_rate = 16000
    vad_cfg.num_threads = 1
    vad_cfg.provider = "cpu"
    return sherpa_onnx.VoiceActivityDetector(vad_cfg, buffer_size_in_seconds=30)


def run_silero_vad_segments(
    vad_detector,
    vad_lock: threading.Lock,
    samples_16k,
) -> list[dict]:
    import numpy as np

    win = 512
    padded = samples_16k
    if len(padded) % win != 0:
        pad_len = win - (len(padded) % win)
        padded = np.concatenate([padded, np.zeros(pad_len, dtype=np.float32)])

    segments: list[dict] = []
    with vad_lock:
        vad_detector.reset()
        try:
            for offset in range(0, len(padded), win):
                vad_detector.accept_waveform(padded[offset : offset + win])
                while not vad_detector.empty():
                    seg = vad_detector.front
                    start_ms = round(seg.start * 1000.0 / 16000.0, 1)
                    dur_ms = round(len(seg.samples) * 1000.0 / 16000.0, 1)
                    segments.append({"startMs": start_ms, "durationMs": dur_ms})
                    vad_detector.pop()
            vad_detector.flush()
            while not vad_detector.empty():
                seg = vad_detector.front
                start_ms = round(seg.start * 1000.0 / 16000.0, 1)
                dur_ms = round(len(seg.samples) * 1000.0 / 16000.0, 1)
                segments.append({"startMs": start_ms, "durationMs": dur_ms})
                vad_detector.pop()
        finally:
            while not vad_detector.empty():
                vad_detector.pop()
            vad_detector.reset()
    return segments


def load_recognizer(
    sherpa_onnx,
    model_path: Path,
    tokens_path: Path,
    language: str = "",
):
    import numpy as np

    norm_lang = normalize_sensevoice_language(language)
    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(model_path),
        tokens=str(tokens_path),
        language=norm_lang,
        use_itn=True,
        num_threads=min(4, os.cpu_count() or 2),
        provider="cpu",
    )
    # Run a 0.25s zero-PCM warmup decode before serving requests.
    warmup_samples = np.zeros(16000 // 4, dtype=np.float32)
    warmup_stream = recognizer.create_stream()
    warmup_stream.accept_waveform(16000, warmup_samples)
    recognizer.decode_stream(warmup_stream)
    return recognizer


def run_server(root: Path, host: str, port: int, explicit_model_dir: str = "") -> None:
    import sherpa_onnx

    mdir = model_dir_path(root, explicit_model_dir)
    model_path = mdir / "model.int8.onnx"
    tokens_path = mdir / "tokens.txt"
    if not model_path.is_file() or not tokens_path.is_file():
        raise SystemExit(
            f"SenseVoice model not found in {mdir}. Run `python3 scripts/standalone-voice.py --setup` first."
        )

    vad_path = silero_vad_model_path(root)
    has_vad = vad_path.is_file() and vad_path.stat().st_size > 0
    has_tts = has_os_local_tts()

    recognizer_lock = threading.Lock()
    recognizers = {
        "": load_recognizer(sherpa_onnx, model_path, tokens_path, language=""),
    }
    vad_lock = threading.Lock()
    vad_detector = create_silero_vad_detector(sherpa_onnx, vad_path) if has_vad else None

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def _send_json(self, code: int, payload: dict) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            try:
                self.send_response(code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError):
                return

        def _send_bytes(
            self,
            code: int,
            payload: bytes,
            content_type: str,
            extra_headers: dict[str, str] | None = None,
        ) -> None:
            try:
                self.send_response(code)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(payload)))
                if extra_headers:
                    for k, v in extra_headers.items():
                        self.send_header(k, v)
                self.end_headers()
                self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError):
                return

        def _enforce_local_origin_guard(self) -> bool:
            ok, err_code = LocalOriginGuard.validate_headers(self.headers)
            if not ok:
                self._send_json(403, {"error": err_code})
                return False
            return True

        def do_GET(self):
            try:
                if not self._enforce_local_origin_guard():
                    return
                if self.path.rstrip("/") in ("", "/health", "/v1/models"):
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "model": "sensevoice-small-int8",
                            "sileroVad": has_vad,
                            "tts": has_tts,
                        },
                    )
                    return
                self._send_json(404, {"error": "not_found"})
            except (BrokenPipeError, ConnectionResetError):
                return
            except Exception as exc:
                try:
                    self._send_json(500, {"error": str(exc)})
                except (BrokenPipeError, ConnectionResetError):
                    return

        def do_POST(self):
            try:
                if not self._enforce_local_origin_guard():
                    return
                route = self.path.split("?")[0].rstrip("/")
                if route not in (
                    "/v1/audio/transcriptions",
                    "/v1/audio/vad",
                    "/v1/audio/speech",
                ):
                    self._send_json(404, {"error": "not_found"})
                    return
                length = int(self.headers.get("Content-Length") or "0")
                if length <= 0 or length > 25 * 1024 * 1024:
                    self._send_json(400, {"error": "invalid_content_length"})
                    return
                body = self.rfile.read(length)
                ctype = self.headers.get("Content-Type", "")

                if route == "/v1/audio/speech":
                    req = json.loads(body.decode("utf-8"))
                    text = str(req.get("input") or req.get("text") or "").strip()
                    if not text:
                        self._send_json(400, {"error": "missing_input"})
                        return
                    voice = str(req.get("voice") or "").strip()
                    fmt = str(req.get("response_format") or "wav").strip().lower()
                    pcm24k = synthesize_local_tts_pcm16_24k(text, voice)
                    if fmt == "pcm":
                        self._send_bytes(
                            200,
                            pcm24k,
                            f"audio/pcm; rate={TTS_SAMPLE_RATE}",
                            {"X-Audio-Sample-Rate": str(TTS_SAMPLE_RATE)},
                        )
                    else:
                        wav_out = encode_pcm16_wav_bytes(pcm24k, TTS_SAMPLE_RATE)
                        self._send_bytes(
                            200,
                            wav_out,
                            "audio/wav",
                            {"X-Audio-Sample-Rate": str(TTS_SAMPLE_RATE)},
                        )
                    return

                try:
                    form_fields: dict[str, str] = {}
                    if "multipart/form-data" in ctype.lower():
                        wav_bytes, form_fields = extract_multipart_form(ctype, body)
                    else:
                        wav_bytes = body
                    samples, sr = decode_wav_float32_mono(wav_bytes)
                except Exception:
                    self._send_json(400, {"error": "invalid_wav_format"})
                    return

                if (
                    isinstance(sr, bool)
                    or not isinstance(sr, int)
                    or not (800 <= sr <= 192000)
                    or len(samples) > sr * 180
                ):
                    self._send_json(400, {"error": "invalid_wav_format"})
                    return

                if route == "/v1/audio/vad":
                    if not has_vad or vad_detector is None:
                        self._send_json(503, {"error": "silero_vad_model_missing"})
                        return
                    samples_16k = resample_float32(samples, sr, 16000)
                    segments = run_silero_vad_segments(
                        vad_detector, vad_lock, samples_16k
                    )
                    self._send_json(
                        200,
                        {"hasSpeech": len(segments) > 0, "segments": segments},
                    )
                    return

                trimmed_samples = trim_edge_silence_float32(samples, sr)
                samples_16k = resample_float32(trimmed_samples, sr, 16000)
                req_lang = normalize_sensevoice_language(
                    form_fields.get("language", "")
                )
                with recognizer_lock:
                    active_recognizer = recognizers.get(req_lang)
                    if active_recognizer is None:
                        active_recognizer = load_recognizer(
                            sherpa_onnx,
                            model_path,
                            tokens_path,
                            language=req_lang,
                        )
                        recognizers[req_lang] = active_recognizer
                    stream = active_recognizer.create_stream()
                    stream.accept_waveform(16000, samples_16k)
                    active_recognizer.decode_stream(stream)
                    raw_text = stream.result.text
                text = re.sub(r"<\|[^|]+\|>", "", raw_text).strip()
                self._send_json(200, {"text": text})
            except (BrokenPipeError, ConnectionResetError):
                return
            except Exception as exc:
                try:
                    self._send_json(500, {"error": str(exc)})
                except (BrokenPipeError, ConnectionResetError):
                    return

    server = ThreadingHTTPServer((host, port), Handler)
    actual_port = server.server_address[1]
    print(
        json.dumps(
            {
                "event": "ready",
                "baseUrl": f"http://{host}:{actual_port}/v1",
                "model": "sensevoice-small-int8",
                "sileroVad": has_vad,
                "tts": has_tts,
            }
        ),
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", default=str(DEFAULT_ROOT))
    parser.add_argument("--model-dir", default="")
    parser.add_argument("--setup", action="store_true")
    parser.add_argument("--status", action="store_true")
    parser.add_argument("--serve", action="store_true")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18791)
    args = parser.parse_args()
    root = Path(args.root).expanduser().resolve()

    if args.setup:
        run_setup(root)
    elif args.status:
        print(json.dumps(check_status(root, args.model_dir)))
    elif args.serve:
        run_server(root, args.host, args.port, args.model_dir)
    else:
        parser.print_help()


if __name__ == "__main__":
    main()
