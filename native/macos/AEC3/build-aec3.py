#!/usr/bin/python3
"""Build the in-process WebRTC echo canceller for one macOS architecture."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

# Audio processing hash from GStreamer's subprojects/webrtc-audio-processing.wrap.
# Abseil and Meson integration hashes come from the verified source's own wrap.
# Build-only wheels are from PyPI's release digests, never installed globally.
ARTIFACTS = {
    "wa.tar.xz": (
        "ae9302824b2038d394f10213cab05312c564a038434269f11dbf68f511f9f9fe",
        "https://gstreamer.freedesktop.org/src/mirror/webrtc-audio-processing/webrtc-audio-processing-2.1.tar.xz",
    ),
    "absl.tar.gz": (
        "f50e5ac311a81382da7fa75b97310e4b9006474f9560ac46f54a9967f07d4ae3",
        "https://github.com/abseil/abseil-cpp/releases/download/20240722.0/abseil-cpp-20240722.0.tar.gz",
    ),
    "absl-meson.zip": (
        "12dd8df1488a314c53e3751abd2750cf233b830651d168b6a9f15e7d0cf71f7b",
        "https://wrapdb.mesonbuild.com/v2/abseil-cpp_20240722.0-3/get_patch",
    ),
    "meson.whl": (
        "82c6818dc81743c96de3a458f06175776ebfde4081195ea31ea6971838f25e38",
        "https://files.pythonhosted.org/packages/e5/2b/46bda4ef5a7ae4135dbfe27fc0368c44e5a349a897a54fdf2cedb8dcb66e/meson-1.7.2-py3-none-any.whl",
    ),
    "ninja.whl": (
        "b33923c8da88e8da20b6053e38deb433f53656441614207e01d283ad02c5e8e7",
        "https://files.pythonhosted.org/packages/4f/b1/3a61b348936b62a386465b1937cd778fa3a5748582e26d832dbab844ff27/ninja-1.11.1.4-py3-none-macosx_10_9_universal2.whl",
    ),
}
HERE = Path(__file__).resolve().parent
ABSL = "subprojects/abseil-cpp-20240722.0"
APM = "webrtc/modules/audio_processing/libwebrtc-audio-processing-2.a"


def run(*args):
    subprocess.run(args, check=True, stdin=subprocess.DEVNULL)


def fetch(cache, offline):
    # Verify a private copy on every build, including offline builds.
    for name, (expected, url) in ARTIFACTS.items():
        cached = cache / name
        if cached.is_file():
            shutil.copyfile(cached, name)
        elif offline:
            raise SystemExit("Missing offline package: " + name)
        else:
            run("/usr/bin/curl", "-q", "-fsSL", "--proto", "=https", "--proto-redir", "=https",
                "--connect-timeout", "10", "--max-time", "120", "--max-filesize", "8000000",
                "-o", name, url)
        if hashlib.sha256(Path(name).read_bytes()).hexdigest() != expected:
            raise SystemExit("SHA256 mismatch: " + name)
        if not cached.exists():
            with tempfile.NamedTemporaryFile(dir=cache, delete=False) as tmp:
                tmp.write(Path(name).read_bytes())
            os.replace(tmp.name, cached)


def prepare():
    Path("wa").mkdir()
    run("/usr/bin/tar", "-xf", "wa.tar.xz", "-C", "wa", "--strip-components=1")
    run("/usr/bin/tar", "-xf", "absl.tar.gz", "-C", "wa/subprojects")
    with zipfile.ZipFile("absl-meson.zip") as z:
        z.extractall("wa/subprojects")
    with zipfile.ZipFile("meson.whl") as z:
        z.extractall("tools")
    with zipfile.ZipFile("ninja.whl") as z:
        binary = Path("tools/ninja")
        binary.write_bytes(z.read("ninja-1.11.1.4.data/scripts/ninja"))
        binary.chmod(0o700)


def build_library(arch):
    arm = arch == "arm64"
    target = arch + "-apple-macos14.0"
    family = "aarch64" if arm else arch
    Path("target.ini").write_text(f"""[binaries]
c = ['/usr/bin/clang', '-target', '{target}']
cpp = ['/usr/bin/clang++', '-target', '{target}']
ar = '/usr/bin/ar'
strip = '/usr/bin/strip'
[properties]
needs_exe_wrapper = true
[host_machine]
system = 'darwin'
cpu_family = '{family}'
cpu = '{arch}'
endian = 'little'
""")
    run("/usr/bin/python3", "-m", "mesonbuild.mesonmain", "setup", "build", "wa",
        "--cross-file", "target.ini", "--wrap-mode=nodownload", "--default-library=static",
        "--buildtype=release", "-Doptimization=2", "-Db_ndebug=true", "-Dcpp_std=c++17",
        "-Dneon=" + ("enabled" if arm else "disabled"))
    run("ninja", "-C", "build", "-j", "1", APM)
    return Path("build") / APM


def package(arch, library, out):
    flags = ["-DWEBRTC_ARCH_ARM64", "-DWEBRTC_HAS_NEON"] if arch == "arm64" else ["-DWEBRTC_ENABLE_AVX2"]
    run("/usr/bin/clang++", "-target", arch + "-apple-macos14.0", "-std=c++17", "-O2", "-DNDEBUG",
        "-DWEBRTC_LIBRARY_IMPL", "-DWEBRTC_ENABLE_SYMBOL_EXPORT", "-DWEBRTC_MAC", "-DWEBRTC_POSIX",
        "-DWEBRTC_APM_DEBUG_DUMP=0", *flags, "-Iwa/webrtc", "-Iwa/" + ABSL,
        "-c", HERE / "SkydiveAEC3.cpp", "-o", "SkydiveAEC3.o")
    result = out / "libSkydiveAEC3.a"
    shutil.copyfile(library, result)
    run("/usr/bin/ar", "rcs", result, "SkydiveAEC3.o")
    run("/usr/bin/lipo", result, "-verify_arch", arch)
    for header in ("SkydiveAEC3.h", "module.modulemap"):
        shutil.copyfile(HERE / header, out / header)
    notices = ["COPYING", "webrtc/LICENSE", "webrtc/PATENTS", ABSL + "/LICENSE", ABSL + "/LICENSE.build"]
    notices.extend(sorted(str(p.relative_to("wa")) for p in Path("wa/webrtc").rglob("*")
                          if p.name in ("LICENSE", "COPYING") and "third_party" in p.parts))
    with (out / "SkydiveAEC3-NOTICES.txt").open("wb") as target:
        for item in notices:
            target.write(("\n=== " + item + " ===\n").encode())
            target.write((Path("wa") / item).read_bytes())


PRODUCTS = ("libSkydiveAEC3.a", "SkydiveAEC3-NOTICES.txt", "SkydiveAEC3.h", "module.modulemap")


def require_build_directory(out):
    if out.is_symlink() or not out.is_dir():
        raise SystemExit("Refusing symlink or non-directory AEC3 output path: " + str(out))
    files = list(out.iterdir())
    if not files:
        return
    if any(f.is_symlink() or not f.is_file() for f in files):
        raise SystemExit("Refusing an unsafe AEC3 output directory: " + str(out))
    try:
        stamp = json.loads((out / "build.json").read_text())
        if isinstance(stamp, dict) and set(stamp.get("products", {})) == set(PRODUCTS):
            return
    except (OSError, ValueError, TypeError):
        pass
    raise SystemExit("Refusing to overwrite an unrecognized AEC3 output directory: " + str(out))


def checksums(arch, out):
    # Do not reuse a different architecture, SDK, wrapper or modified artifact.
    def digest(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()

    sources = ("build-aec3.py", "SkydiveAEC3.cpp", "SkydiveAEC3.h", "module.modulemap")
    return {
        "arch": arch,
        "sdk": subprocess.check_output(["/usr/bin/xcrun", "--sdk", "macosx", "--show-sdk-version"], text=True).strip(),
        "sources": {name: digest(HERE / name) for name in sources},
        "products": {name: digest(out / name) for name in PRODUCTS},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--arch", choices=("arm64", "x86_64"), required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    if sys.platform != "darwin":
        raise SystemExit("macOS and Xcode command line tools are required")
    os.umask(0o077)
    os.setpriority(os.PRIO_PROCESS, 0, max(15, os.getpriority(os.PRIO_PROCESS, 0)))
    cache, out = args.cache.absolute(), args.output.absolute()
    cache.mkdir(parents=True, exist_ok=True)
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.exists() or out.is_symlink():
        require_build_directory(out)
        stamp = out / "build.json"
        if stamp.is_file():
            try:
                if json.loads(stamp.read_text()) == checksums(args.arch, out):
                    print("Reusing verified WebRTC audio processing build for", args.arch)
                    return
            except Exception:
                pass
        print("Rebuilding stale or incomplete AEC3 build cache for", args.arch)
    with tempfile.TemporaryDirectory(prefix="aec3-", dir=out.parent) as temp:
        root = Path(temp)
        (root / "home").mkdir()
        (root / "tmp").mkdir()
        os.environ.clear()
        os.environ.update(HOME=str(root / "home"), TMPDIR=str(root / "tmp") + "/",
                          PATH=str(root / "tools") + ":/usr/bin:/bin:/usr/sbin:/sbin",
                          PYTHONNOUSERSITE="1", PYTHONPATH=str(root / "tools"),
                          CLANG_MODULE_CACHE_PATH=str(root / "tmp/clang-cache"),
                          MACOSX_DEPLOYMENT_TARGET="14.0", ZERO_AR_DATE="1")
        os.environ["SDKROOT"] = subprocess.check_output(
            ["/usr/bin/xcrun", "--sdk", "macosx", "--show-sdk-path"], text=True).strip()
        os.chdir(root)
        fetch(cache, args.offline)
        prepare()
        library = build_library(args.arch)
        stage = root / "stage"
        stage.mkdir()
        package(args.arch, library, stage)
        (stage / "build.json").write_text(json.dumps(checksums(args.arch, stage), indent=2) + "\n")
        if out.exists() or out.is_symlink():
            require_build_directory(out)
            # Publish the stamp last. Never recursively remove a caller's directory.
            for name in (*PRODUCTS, "build.json"):
                (stage / name).replace(out / name)
        else:
            stage.rename(out)
        os.chdir(out.parent)


if __name__ == "__main__":
    main()
