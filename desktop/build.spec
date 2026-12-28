import os

from PyInstaller.utils.hooks import collect_submodules

desktop = SPECPATH
root = os.path.dirname(desktop)

a = Analysis(
    [os.path.join(desktop, "main.py")],
    pathex=[root],
    datas=[
        (os.path.join(root, "ui"), "ui"),
        (os.path.join(root, "extension", "markdown.js"), "extension"),
        (os.path.join(root, "extension", "markdown.css"), "extension"),
    ],
    hiddenimports=collect_submodules("engine") + collect_submodules("uvicorn"),
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.zipfiles,
    a.datas,
    name="BrowserAgent",
    console=False,
    upx=False,
)
