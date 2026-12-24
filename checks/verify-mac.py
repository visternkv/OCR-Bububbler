"""Inspect the Mac ZIP and exercise Install.command with disposable Photoshop folders."""
import json
from pathlib import Path
import plistlib
import struct
import subprocess
import sys
import tempfile
import zipfile


with tempfile.TemporaryDirectory() as temp:
    base = Path(temp)
    with zipfile.ZipFile(sys.argv[1]) as archive:
        assert archive.testzip() is None
        assert not any(n.endswith((".exe", ".dll", "test-workers.html", "engine-test-hooks.js")) for n in archive.namelist())
        for item in archive.infolist():
            path = Path(archive.extract(item, base))
            path.chmod(item.external_attr >> 16 & 0o777)
    folder = base / "OCR-Bububbler-macOS"
    plugin = folder / "OCR-Bububbler"
    installer = folder / "Install.command"
    manifest = json.loads((plugin / "manifest.json").read_text())
    assert manifest["id"] == "ai.ilin.manhwa.ocr"
    app = plugin / "OCR-Bububbler-Worker.app/Contents"
    info = plistlib.loads((app / "Info.plist").read_bytes())
    assert info["CFBundleVersion"] == manifest["version"]
    exe = app / "MacOS" / info["CFBundleExecutable"]
    assert installer.stat().st_mode & exe.stat().st_mode & 0o111
    binary = exe.read_bytes()
    assert struct.unpack_from(">II", binary) == (0xCAFEBABE, 2)
    for i, cpu in enumerate((0x01000007, 0x0100000C)):
        arch, sub, start, size, align = struct.unpack_from(">IIIII", binary, 8 + 20*i)
        assert arch == cpu and start % (1 << align) == 0 and start + size <= len(binary)
        assert struct.unpack_from("<III", binary, start) == (0xFEEDFACF, cpu, sub)
    print("PASS: ZIP, app metadata, Intel and Apple Silicon",flush=True)

    # Use the real shell logic with OS commands replaced only in the test copy.
    apps = base / "Applications"
    for year in [2022,2023,2025]:
        parent = apps / f"Adobe Photoshop {year}"
        contents = parent / f"Adobe Photoshop {year}.app/Contents"
        contents.mkdir(parents=True)
        (contents / "Info.plist").write_text(str(year-1999))
    script = installer.read_text()
    script = script.replace('in /Applications/', 'in "$HOME"/Applications/').replace(' "$HOME"/Applications/Adobe\\ Photoshop*/*.app; do', '; do')
    script = script.replace('main\n', r'''
uname(){ echo Darwin; }
sw_vers(){ echo 14.0; }
pgrep(){ return 1; }
open(){ test -d "$2"; echo "opened worker"; }
ditto(){ cp -R "$1" "$2"; }
plutil(){
  case "$2" in
   CFBundleIdentifier) echo com.adobe.Photoshop ;;
   CFBundleShortVersionString) cat "$6" ;;
   id) grep -q ai.ilin.manhwa.ocr "$6" && echo ai.ilin.manhwa.ocr ;;
  esac
}
sudo(){ exit 91; }
main
''')
    assert 'in "$HOME"/Applications/' in script and 'in /Applications/' not in script
    installer.write_text(script)
    def run(choice):
        result = subprocess.run(["/bin/bash",str(installer)],cwd=base,env={"HOME":temp},
            text=True,input=f"{choice}\n\n",capture_output=True)
        assert "2022" not in result.stdout
        return result
    target = apps / "Adobe Photoshop 2023/Plug-ins/OCR-Bububbler"
    result = run(1)
    assert result.returncode == 0 and 'opened worker' in result.stdout, result
    assert (target/"engine.js").read_bytes() == (plugin/"engine.js").read_bytes()
    (target/"old").touch()
    assert run(1).returncode == 0 and not (target/"old").exists()
    conflict = apps / "Adobe Photoshop 2025/Plug-ins/OCR-Bububbler"
    conflict.mkdir(parents=True)
    (conflict/"manifest.json").write_text("{}")
    assert run(2).returncode != 0 and (conflict/"manifest.json").read_text() == "{}"
    print("PASS: Photoshop discovery, installation, upgrade, unrelated folder preserved")
