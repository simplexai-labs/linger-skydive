#!/usr/bin/env python3
"""
Standalone local voice setup & OpenAI-compatible ASR server.

Mode 2 (no Linger installation required):
  1) One-command setup (zero 2GB PyTorch!):
       python3 scripts/standalone-voice.py --setup
     - Creates ~/.linger-skydive/venv (prefers `uv`, falls back to `python3 -m venv`)
     - Installs `sherpa-onnx`, `numpy`, `soundfile`, and `--no-deps silero-vad`
     - Downloads SenseVoice-Small int8 (`model.int8.onnx` + `tokens.txt`) from
       hf-mirror.com (primary) / huggingface.co (fallback) into
       ~/.linger-skydive/models/sensevoice/

  2) Status check:
       python3 scripts/standalone-voice.py --status

  3) Run local OpenAI-compatible STT server (`POST /v1/audio/transcriptions`):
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
import urllib.request
import wave
from email.parser import BytesParser
from email.policy import default as email_default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DEFAULT_ROOT = Path.home() / ".linger-skydive"
SENSEVOICE_URLS = (
    "https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main",
    "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main",
)
SENSEVOICE_FILES = ("model.int8.onnx", "tokens.txt")


def venv_python_path(root: Path) -> Path:
    if os.name == "nt":
        return root / "venv" / "Scripts" / "python.exe"
    return root / "venv" / "bin" / "python"


def model_dir_path(root: Path, explicit_model_dir: str = "") -> Path:
    if explicit_model_dir:
        return Path(explicit_model_dir).expanduser().resolve()
    primary = root / "models" / "sensevoice"
    if all((primary / f).is_file() for f in SENSEVOICE_FILES):
        return primary
    fallback_candidates = (
        Path.home() / "whi1597" / "models" / "speech" / "sensevoice-small",
        Path.home() / ".cache" / "sherpa-onnx" / "sensevoice",
    )
    for cand in fallback_candidates:
        if all((cand / f).is_file() for f in SENSEVOICE_FILES):
            return cand
    return primary


def check_status(root: Path, explicit_model_dir: str = "") -> dict:
    py = venv_python_path(root)
    mdir = model_dir_path(root, explicit_model_dir)
    venv_ready = py.is_file()
    sherpa_ready = False
    if venv_ready:
        res = subprocess.run(
            [str(py), "-c", "import sherpa_onnx, numpy"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        sherpa_ready = res.returncode == 0
    model_ready = all((mdir / f).is_file() and (mdir / f).stat().st_size > 0 for f in SENSEVOICE_FILES)
    return {
        "ready": bool(venv_ready and sherpa_ready and model_ready),
        "venvReady": bool(venv_ready and sherpa_ready),
        "modelReady": model_ready,
        "venvPython": str(py),
        "modelDir": str(mdir),
    }


def download_file(fname: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    last_err = None
    for base in SENSEVOICE_URLS:
        url = f"{base}/{fname}"
        print(f"[setup-voice] Downloading {fname} from {base} ...", flush=True)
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
                        print(f"\r[setup-voice] {fname}: {pct}% ({done // 1048576}/{total // 1048576} MB)", end="", flush=True)
            print("", flush=True)
            tmp.replace(dest)
            return
        except Exception as exc:
            last_err = exc
            if tmp.exists():
                tmp.unlink(missing_ok=True)
            print(f"[setup-voice] Mirror failed ({exc}), trying next...", flush=True)
    raise RuntimeError(f"Failed to download {fname}: {last_err}")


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

    print("[setup-voice] Installing sherpa-onnx, numpy, soundfile, silero-vad (no PyTorch)...", flush=True)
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

    mdir = model_dir_path(root)
    for fname in SENSEVOICE_FILES:
        target = mdir / fname
        if target.is_file() and target.stat().st_size > 0:
            print(f"[setup-voice] Cached {target}", flush=True)
        else:
            download_file(fname, target)

    status = check_status(root)
    print(json.dumps(status), flush=True)
    return status


def extract_multipart_file(content_type: str, body: bytes) -> bytes:
    header = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8")
    msg = BytesParser(policy=email_default).parsebytes(header + body)
    if msg.is_multipart():
        for part in msg.iter_parts():
            disp = part.get("Content-Disposition", "")
            if 'name="file"' in disp or part.get_filename():
                payload = part.get_payload(decode=True)
                if payload:
                    return payload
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


def run_server(root: Path, host: str, port: int, explicit_model_dir: str = "") -> None:
    import numpy as np
    import sherpa_onnx

    mdir = model_dir_path(root, explicit_model_dir)
    model_path = mdir / "model.int8.onnx"
    tokens_path = mdir / "tokens.txt"
    if not model_path.is_file() or not tokens_path.is_file():
        raise SystemExit(
            f"SenseVoice model not found in {mdir}. Run `python3 scripts/standalone-voice.py --setup` first."
        )

    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(model_path),
        tokens=str(tokens_path),
        use_itn=True,
        num_threads=min(4, os.cpu_count() or 2),
        provider="cpu",
    )

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def _send_json(self, code: int, payload: dict) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            if self.path.rstrip("/") in ("", "/health", "/v1/models"):
                self._send_json(200, {"ok": True, "model": "sensevoice-small-int8"})
                return
            self._send_json(404, {"error": "not_found"})

        def do_POST(self):
            if self.path.split("?")[0].rstrip("/") != "/v1/audio/transcriptions":
                self._send_json(404, {"error": "not_found"})
                return
            try:
                length = int(self.headers.get("Content-Length") or "0")
                if length <= 0 or length > 25 * 1024 * 1024:
                    self._send_json(400, {"error": "invalid_content_length"})
                    return
                body = self.rfile.read(length)
                ctype = self.headers.get("Content-Type", "")
                wav_bytes = (
                    extract_multipart_file(ctype, body)
                    if "multipart/form-data" in ctype.lower()
                    else body
                )
                samples, sr = decode_wav_float32_mono(wav_bytes)
                if sr != 16000 and len(samples) > 0:
                    x_old = np.linspace(0.0, 1.0, len(samples), endpoint=False)
                    new_len = max(1, int(round(len(samples) * 16000 / sr)))
                    x_new = np.linspace(0.0, 1.0, new_len, endpoint=False)
                    samples = np.interp(x_new, x_old, samples).astype(np.float32)
                stream = recognizer.create_stream()
                stream.accept_waveform(16000, samples)
                recognizer.decode_stream(stream)
                text = re.sub(r"<\|[^|]+\|>", "", stream.result.text).strip()
                self._send_json(200, {"text": text})
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})

    server = ThreadingHTTPServer((host, port), Handler)
    actual_port = server.server_address[1]
    print(
        json.dumps({"event": "ready", "baseUrl": f"http://{host}:{actual_port}/v1", "model": "sensevoice-small-int8"}),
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

    if args.status:
        print(json.dumps(check_status(root, args.model_dir)), flush=True)
    elif args.setup:
        run_setup(root)
    elif args.serve:
        run_server(root, args.host, args.port, args.model_dir)
    else:
        parser.print_help()


if __name__ == "__main__":
    main()
