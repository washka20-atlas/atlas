"""Manual Atlas loopback benchmark. Run with ATLAS_TESTING=1 and two local helper binaries."""

import argparse
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import shutil
import signal
from statistics import median
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
MODES = ("personal", "relay", "direct", "internet")
ROUTES = {
    "personal": "Private local project. No sync route.",
    "relay": "Separate Go relay with loopback HTTP and WebSocket.",
    "direct": "Owner-hosted Go service with pinned TLS on 127.0.0.1.",
    "internet": "Test-only iroh QUIC on loopback with pinned TLS. No public rendezvous or relay.",
}


def executable(key, default):
    file = Path(os.environ.get(key, default)).resolve()
    if not file.is_file() or not os.access(file, os.X_OK):
        raise SystemExit(f"Set {key} to the local executable.")
    return file


def inputs():
    files = {path: ROOT / path for path in (
        "index.html", "library.html", "library.js", "library.css", "catalog.py", "bridge.py",
        "checks/clients.cjs", "checks/latency.cjs", "checks/latency.py", "checks/browser.cjs",
    )}
    for folder, extensions in (("macOS", {".py", ".js", ".css"}), ("ui", {".js", ".css", ".png", ".ttf"})):
        for path in (ROOT / folder).iterdir():
            if path.suffix in extensions and path.is_file() and not path.is_symlink():
                files[path.relative_to(ROOT).as_posix()] = path
    files["bin/atlas-sync"] = executable("ATLAS_RELAY_BINARY", ROOT.parent / "bin/atlas-sync")
    files["bin/atlas-internet"] = executable("ATLAS_INTERNET_BINARY", ROOT.parent / "internet-target/release/atlas-internet")
    return files


def fingerprint(files):
    signature = hashlib.sha256()
    for name, file in sorted(files.items()):
        signature.update(name.encode())
        with file.open("rb") as stream:
            signature.update(hashlib.file_digest(stream, "sha256").digest())
    return signature.hexdigest()[:16]


def freeze(root):
    subprocess.run(["node", ROOT / "checks/browser.cjs"], check=True)
    # All four modes use one immutable input snapshot, even during development.
    copied = {}
    for name, file in inputs().items():
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        copied[name] = Path(shutil.copy2(file, target))
    (root / "workspace").mkdir()
    (root / "workspace/screens.json").write_text('{"screens":[]}', encoding="utf-8")
    (root / "examples").mkdir()
    scratch = root / "temp"
    scratch.mkdir(mode=0o700)
    env = {
        "PATH": os.environ["PATH"], "HOME": str(root), "TMPDIR": str(scratch),
        "ATLAS_TESTING": "1", "ATLAS_PYTHON": sys.executable,
        "ATLAS_RELAY_BINARY": str(copied["bin/atlas-sync"]),
        "ATLAS_INTERNET_BINARY": str(copied["bin/atlas-internet"]),
        "ATLAS_PLAYWRIGHT": os.environ.get("ATLAS_PLAYWRIGHT", str(ROOT / "node_modules/playwright")),
    }
    if "ATLAS_EXECUTABLE" in os.environ:
        env["ATLAS_EXECUTABLE"] = str(executable("ATLAS_EXECUTABLE", ""))
    else:
        env["PLAYWRIGHT_BROWSERS_PATH"] = os.environ.get(
            "PLAYWRIGHT_BROWSERS_PATH", str(Path.home() / ("Library/Caches/ms-playwright" if sys.platform=="darwin" else ".cache/ms-playwright"))
        )
    signature = fingerprint(copied)
    if signature != fingerprint(inputs()):
        raise SystemExit("Input files changed while taking the local snapshot. Run again.")
    return env, signature


def run(root, env, mode):
    with subprocess.Popen(["node", "checks/latency.cjs", mode], cwd=root, env=env,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True) as process:
        try:
            stdout, stderr = process.communicate(timeout=180)
        except BaseException:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
            raise
        if process.returncode:
            stage = next((s for s in stderr.decode(errors="replace").splitlines()
                          if s.startswith("Atlas loopback check failed during ")), "Local measurement failed")
            raise SystemExit(f"{mode}: {stage}")
        return json.loads(stdout)


def distribution(values):
    if not values or not all(math.isfinite(v) and v >= 0 for v in values):
        raise ValueError("Invalid sample.")
    return {"median": round(median(values), 1),
            "p95": round(sorted(values)[math.ceil(len(values)*.95)-1], 1)}


def summarize(rows):
    if len(rows) < 20 or any(row.keys() != rows[0].keys() for row in rows):
        raise ValueError("Incomplete sample set.")
    fields = rows[0]
    return {"samples": len(rows), "ms": {key: distribution([row[key] for row in rows]) for key in fields}}


def result(sample):
    chat, files = sample["chat"], sample["files"]
    summary = {"route": ROUTES[sample["mode"]], "chat": summarize(chat), "file": summarize(files)}
    if sample["mode"] != "personal":
        summary["chat_by_direction"] = {
            "owner_to_peer": summarize(chat[::2]), "peer_to_owner": summarize(chat[1::2])
        }
    summary["recovery"] = {key: round(value, 1) if type(value) is float else value
                           for key, value in sample["recovery"].items()}
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="Write aggregate JSON here instead of stdout.")
    args = parser.parse_args()
    if os.environ.get("ATLAS_TESTING") != "1":
        raise SystemExit("This benchmark requires ATLAS_TESTING=1.")
    data = {
        "started_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "platform": f"{platform.system()} {platform.machine()}",
        "scope": "One machine, fresh isolated profiles, loopback only. No WAN, physical display or model calls.",
        "clock": "Node performance.now, cumulative milliseconds. Median and nearest-rank p95.",
        "chat": "Unique 64-byte messages, serial, alternating sender in shared modes. Timing starts at Playwright Enter after filling the composer.",
        "file": "Replace one 1 MiB HTML file through the project API with the browser closed. Includes request serialization. Byte equality verified outside the timer.",
        "commit": "First observation of a newer committed record in each temporary SQLite database, opened read-only.",
        "queue_drained": "First empty sender outbox after the new commit. This records delivery acknowledgement, not human reading.",
        "max_poll_gap": "Largest actual interval between database probes in each sample. Detection is an upper bound.",
        "dom": "First observation of the exact message in the chat DOM, including browser automation overhead.",
        "visible": "Center of the message passes a viewport hit test after two requestAnimationFrame callbacks. Includes automation overhead. This is a paint proxy.",
        "recovery": "One sender restart per mode. Shared: disconnect, queue one message, restart offline, resume, observe exactly one copy on each side. Times start at route resume.",
        "modes": {},
    }
    with tempfile.TemporaryDirectory(prefix="atlas-latency-snapshot-") as folder:
        root = Path(folder).resolve()
        env, data["input_fingerprint"] = freeze(root)
        for mode in MODES:
            sample = run(root, env, mode)
            data["chromium"] = sample["version"]
            data["chat_warmups"] = sample["warmups"]
            data["nominal_poll_interval_ms"] = sample["poll_ms"]
            data["modes"][mode] = result(sample)
            if args.output:
                stats = data["modes"][mode]["chat"]["ms"]
                print(mode, json.dumps(stats), flush=True)
        data["source_changed_during_run"] = fingerprint(inputs()) != data["input_fingerprint"]
    data["finished_utc"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    report = json.dumps(data, ensure_ascii=False, allow_nan=False, indent=2) + "\n"
    if args.output:
        args.output.parent.mkdir(exist_ok=True, parents=True)
        with tempfile.NamedTemporaryFile("w", dir=args.output.parent, delete=False, encoding="utf-8") as f:
            f.write(report)
        Path(f.name).replace(args.output)
    else:
        print(report, end="")


if __name__ == "__main__":
    main()
