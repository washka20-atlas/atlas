"""Build Linux archives from an explicit list of files."""
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile


ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
CADDY = "2.11.9"
# https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_checksums.txt
CADDY_SHA512 = {
    "amd64": "0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75",
    "arm64": "9e5e76d7888542924de2c25353ae87c5f77e2a22c5b1198633cae13688922282e05383d142599205c88d8d80eee5e967d291214d7abce4835329a191b20dd6e0",
}
FILES = (
    "Makefile", ".dockerignore", "docs/linux.md", "deploy/admin.py",
    "deploy/Dockerfile", "deploy/Caddyfile", "deploy/compose.yaml",
    "deploy/compose.external.yaml", "deploy/compose.caddy.yaml",
    "deploy/atlas-sync.service", "deploy/atlas-sync-caddy.service",
)


def download_caddy(dest, arch):
    filename = f"caddy_{CADDY}_linux_{arch}.tar.gz"
    url = f"https://github.com/caddyserver/caddy/releases/download/v{CADDY}/{filename}"
    archive = dest.parent / filename
    subprocess.run(["curl", "--proto", "=https", "--proto-redir", "=https",
                    "-fsSL", "--retry", "3", "--retry-all-errors", "--retry-max-time", "180",
                    "--max-time", "180", "-o", archive, url],
                   check=True)
    if hashlib.sha512(archive.read_bytes()).hexdigest() != CADDY_SHA512[arch]:
        raise SystemExit(f"Checksum mismatch for {filename}")
    with tarfile.open(archive, "r:gz") as src:
        for member, path in (("caddy", "bin/caddy"), ("LICENSE", "Caddy-LICENSE")):
            with src.extractfile(member) as source, (dest / path).open("wb") as target:
                shutil.copyfileobj(source, target)
    (dest / "bin/caddy").chmod(0o755)


def build(dest, arch, version):
    (dest / "bin").mkdir(parents=True)
    for name in FILES:
        (dest / name).parent.mkdir(exist_ok=True)
        shutil.copyfile(ROOT / name, dest / name)
    subprocess.run(
        ["go", "build", "-mod=readonly", "-trimpath", "-buildvcs=false",
         "-o", dest / "bin/atlas-sync", "./cmd/atlas-sync"],
        cwd=ROOT / "server", check=True,
        env={**os.environ, "GOOS": "linux", "GOARCH": arch, "CGO_ENABLED": "0"},
    )
    download_caddy(dest, arch)
    manifest = {
        "version": version, "arch": arch, "storage": 1, "caddy": CADDY,
        "files": {name: hashlib.sha256((dest / name).read_bytes()).hexdigest()
                  for name in (*FILES, "bin/atlas-sync", "bin/caddy", "Caddy-LICENSE")},
    }
    (dest / "release.json").write_text(json.dumps(manifest, indent=2) + "\n")


def anonymize(info):
    info.uid = info.gid = info.mtime = 0
    info.uname = info.gname = ""
    info.pax_headers = {}
    return info


def main():
    version = os.getenv("VERSION", "0.5.4")
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._+-]{0,80}", version):
        raise SystemExit("Invalid version")
    DIST.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=DIST) as temp:
        tmp = Path(temp)
        sums = []
        for arch in CADDY_SHA512:
            name = f"atlas-linux-{arch}"
            print(f"{name} {version}", flush=True)
            build(tmp / name, arch, version)
            output = tmp / f"{name}.tar.gz"
            with gzip.GzipFile(output, "wb", mtime=0) as compressed:
                with tarfile.open(fileobj=compressed, mode="w") as bundle:
                    bundle.add(tmp / name, arcname=name, filter=anonymize)
            sums.append(f"{hashlib.sha256(output.read_bytes()).hexdigest()}  {output.name}\n")
        (tmp / "SHA256SUMS").write_text("".join(sums))
        for file in (*tmp.glob("atlas-linux-*.tar.gz"), tmp / "SHA256SUMS"):
            file.replace(DIST / file.name)
            print(DIST / file.name)


if __name__ == "__main__":
    main()
