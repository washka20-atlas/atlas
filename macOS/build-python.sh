#!/bin/bash
set -euo pipefail
umask 077

root=$(cd "$(dirname "$0")/.." && pwd -P)
mkdir -p "${1:?Use a fresh output directory}"
out=$(cd "$1" && pwd -P)
if [[ -e "$out/python" || -L "$out/python" || -e "$out/venv" || -L "$out/venv" ]]; then
    echo "The output directory already contains a Python installation. Choose a fresh directory." >&2
    exit 1
fi
arch=$(uname -m)
case "$arch" in
    arm64)
        target=aarch64
        digest=181427362c2020b901e316118aecf7f1c8960a5cba34981c597e2dde35b01793 ;;
    x86_64)
        target=x86_64
        digest=7acd7e68e2acfc14a3ef90b9b542083a098cd2a34372827cc3169482b7516391
        cargo --version
        rustc --version ;;
    *) echo "Unsupported macOS architecture: $arch" >&2; exit 1 ;;
esac

work=$(mktemp -d "$out/.bootstrap.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$work"
unset PYTHONHOME PYTHONPATH VIRTUAL_ENV
export MACOSX_DEPLOYMENT_TARGET=14.0 PIP_CONFIG_FILE=/dev/null
export TMPDIR="$work"

fetch() {
    curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --max-time 240 "$1" -o "$2"
    printf '%s  %s\n' "$3" "$2" | shasum -a 256 -c -
}

# https://github.com/astral-sh/python-build-standalone/releases/tag/20261215
fetch "https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.13.18%2B20261215-$target-apple-darwin-install_only.tar.gz" python.tar.gz "$digest"
tar -xzf python.tar.gz
mv python "$out/python"
"$out/python/bin/python3" -I -m venv "$out/venv"
python="$out/venv/bin/python"
export PATH="$out/venv/bin:$PATH"

# CPython 3.13 macOS wheels, including the complete build dependency set.
cat > wheels.txt <<'WHEELS'
msgspec==0.23.0 --hash=sha256:4a3a40bec3559c6fc5fad1f2641f03d59104b2a1f069b5c146ae9fbb857e7c63 \
    --hash=sha256:2e852f554a1a8e521f6727da6faa85a6f6d0e2ed34eef29030e51d1991b636b6
altgraph==0.17.5 --hash=sha256:f3a22400bce1b0c701683820ac4f3b159cd301acab067c51c653e06961600597
certifi==2026.11.20 --hash=sha256:7422df25243767b9877031a2248cb14d09ddac9beee846f4cef3d5c9191d488f
cffi==2.1.1 --hash=sha256:9d2055050ea716bd38b7f7f1579c275386646b4894c155a3e2f3cd62ed41b7c6 \
    --hash=sha256:19ee6127ee34de7d83ce3d371ebc5ed91addbdcc39f9ab15ce4eb35a4e534971
jaraco.classes==3.4.0 --hash=sha256:f662826b6bed8cace05e7ff873ce0f9283b5c924470fe664fff1c2f00f581790
jaraco.context==6.1.2 --hash=sha256:bf8150b79a2d5d91ae48629d8b427a8f7ba0e1097dd6202a9059f29a36379535
jaraco.functools==4.6.0 --hash=sha256:99e3dc0060c5cbe8fcd1cdb36258e2a65ca40f1566b2033b12abb1bb44dd3c30
keyring==25.7.0 --hash=sha256:be4a0b195f149690c166e850609a477c532ddbfbaed96a404d4e43f8d5e2689f
macholib==1.16.4 --hash=sha256:da1a3fa8266e30f0ce7e97c6a54eefaae8edd1e5f86f3eb8b95457cae90265ea
more-itertools==11.2.1 --hash=sha256:35a7377edd1dd6608dcb2cdf534ded55ea32d49448875ad042cd3f879fb1ded0
packaging==26.4 --hash=sha256:81383611a09c1bc0b08b76e0fd5829d7c6824c65b27a6aee339da133f4233ea2
pycparser==3.12 --hash=sha256:a076f3f489b39b43ed13563a1dafe42447445bec2e294154ec5c57fcdda4c85e
pyinstaller-hooks-contrib==2026.11 --hash=sha256:20709535dc4e30d19b1767097ce622f40e12c3112b88d084a1289d01f1183f1b
pyinstaller==6.22.3 --hash=sha256:052f4a1cd4f81092ccb7a18fe8ebc9ecf832a5917317e39fb3775af4e959b253
pynacl==1.6.2 --hash=sha256:c949ea47e4206af7c8f604b8278093b674f7c79ed0d4719cc836902bf4517465
setuptools==84.2.1 --hash=sha256:ca140b45d5325a9478f880e351484f62fef15f336462e449ca0c03c873d589c2
websockets==17.4 --hash=sha256:156221ad7638b5abccefd6f798916bf3f8ffd6ac51480eb4ba5b05df914ccbf3 \
    --hash=sha256:74e46409666c358b93fce0d8c6f4cb107d8dd7cba1302a38d49adf6fa8193c7e
zstandard==0.26.0 --hash=sha256:884483bc654d345b70a8e219a5711967366d5ee9f5eb4e3e73702f66a0c6ed6d --hash=sha256:18c9ec7ddfef93020c2b642a0ab7c18344aa0e3e74e17d74c202a33b97e41624
WHEELS
if [[ "$arch" == arm64 ]]; then
    echo 'cryptography==51.0.1 --hash=sha256:bd30acaa76c9f3a0037cb2a9250558bf207b98b9fc97dc1322654986f8a789c2' >> wheels.txt
else
    echo 'maturin==1.17.1 --hash=sha256:9674e33508c643070b87b8e50cf10905d8a3b9c7d8f117b6ccf13608a3dd955d --hash=sha256:6438596b57d6a4a8e7e3e3953ae4772cc6a37aea2270dfe7558b63549a1ad6e3' >> wheels.txt
fi
pip=("$python" -I -m pip --isolated --disable-pip-version-check --no-cache-dir)
"${pip[@]}" install --only-binary=:all: --require-hashes -r wheels.txt

if [[ "$arch" == x86_64 ]]; then
    # PyPI has no Intel wheel for this release. Avoid linking the runner's Homebrew OpenSSL.
    fetch https://github.com/openssl/openssl/releases/download/openssl-3.5.10/openssl-3.5.10.tar.gz \
        openssl.tar.gz 809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03
    tar -xzf openssl.tar.gz
    (
        cd openssl-3.5.10
        /usr/bin/perl ./Configure darwin64-x86_64-cc no-shared no-module no-tests -mmacosx-version-min=14.0
        make -j4 build_libs
    ) > openssl.log 2>&1 || { tail -60 openssl.log >&2; exit 1; }
    export OPENSSL_LIB_DIR="$work/openssl-3.5.10" OPENSSL_INCLUDE_DIR="$work/openssl-3.5.10/include"
    export OPENSSL_STATIC=1 CARGO_HOME="$work/cargo"
    echo 'cryptography==51.0.1 --hash=sha256:1f763c5bcb70bd3edcf94ba085ea576de3e1f8ca77703b7c06838a67762d7483' > source.txt
    "${pip[@]}" install --no-build-isolation --no-binary=cryptography --no-deps --require-hashes -r source.txt
fi

"${pip[@]}" install --dry-run --no-index -r "$root/requirements-build.txt"
"${pip[@]}" check
"$python" -I - "$arch" <<'PY'
import platform
import ssl
import subprocess
import sys
from pathlib import Path
from cryptography.hazmat.bindings import _rust

if platform.machine() != sys.argv[1]:
    sys.exit("Unexpected Python architecture")
for binary in (Path(sys.base_prefix) / "lib/libpython3.13.dylib", Path(_rust.__file__)):
    deps = subprocess.check_output(["otool", "-arch", sys.argv[1], "-L", binary], text=True)
    if "libcrypto." in deps or "libssl." in deps:
        sys.exit(f"Unexpected dynamic OpenSSL dependency in {binary.name}")
print(platform.machine(), sys.version.split()[0], ssl.OPENSSL_VERSION)
PY
printf 'ATLAS_PYTHON=%s\n' "$python"
