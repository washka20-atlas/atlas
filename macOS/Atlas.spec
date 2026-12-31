"""Пакет со встроенной консольной службой. Окно запускает Swift."""
from pathlib import Path
import os

src = Path(SPECPATH)
assets = ["atlas-host.js", "atlas-review.css", "atlas-review.js"]
imports = [
    "mcp", "library_mcp", "mcp_sdk", "mcp_runtime", "desktop_link", "edit_history", "materials",
    "bridge", "catalog", "variants", "projects", "reviews", "providers",
    "sandbox_changes", "direct", "transport", "internet_link", "team_tools", "keyring.backends.macOS",
]
a = Analysis(
    [str(src / "host.py")],
    pathex=[str(src), str(src.parent)],
    datas=[(str(src / name), ".") for name in assets],
    hiddenimports=imports,
)
pyz = PYZ(a.pure)
host = EXE(pyz, a.scripts, [], exclude_binaries=True, name="atlas-host", console=True, upx=False)
directory = COLLECT(host, a.binaries, a.datas, name="atlas-host", upx=False)
if os.environ.get('ATLAS_COMPONENT_BUILD') != '1':
    app = BUNDLE(directory, name="Атлас.app", icon=str(src / "Atlas.icns"),
                 bundle_identifier="local.artifactcanvas.Atlas")
