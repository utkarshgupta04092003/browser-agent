import os

from PyInstaller.utils.hooks import collect_data_files, collect_submodules, copy_metadata

desktop = SPECPATH
root = os.path.dirname(desktop)

a = Analysis(
    [os.path.join(desktop, "main.py")],
    pathex=[root],
    datas=[
        (os.path.join(root, "ui"), "ui"),
        (os.path.join(root, "extension", "markdown.js"), "extension"),
        (os.path.join(root, "extension", "markdown.css"), "extension"),
        (os.path.join(root, "LICENSE"), "."),
    ] + collect_data_files("browser_use") + collect_data_files("browser_harness")
      + collect_data_files("genai_prices")
      + copy_metadata("browser-use", recursive=True) + copy_metadata("browser-harness", recursive=True)
      + copy_metadata("genai-prices", recursive=True),
    hiddenimports=collect_submodules("engine") + collect_submodules("uvicorn")
      + ["browser_harness.daemon", "browser_use.repl.worker", "keyring.backends.Windows"],
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.zipfiles,
    a.datas,
    name="BrowserAgent",
    console=True,
    hide_console="hide-early",
    icon=os.path.join(root, "extension", "icons", "icon128.png"),
    upx=False,
)
