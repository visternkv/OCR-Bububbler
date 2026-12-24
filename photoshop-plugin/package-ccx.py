import base64
import json
from pathlib import Path
import sys
import zipfile

output = Path(sys.argv[1])
entries = json.load(sys.stdin)
partial = output.with_suffix(".ccx.part")
try:
    with zipfile.ZipFile(partial, "w", zipfile.ZIP_DEFLATED, compresslevel=5) as archive:
        for name, path in entries["manifest"]:
            archive.write(path, name)
        for path in map(Path, entries["packed"]):
            name = json.dumps(path.name).encode("ascii")
            data = base64.b64encode(path.read_bytes())
            script = b"globalThis.ilinOcrResource(" + name + b",\"" + data + b"\");\n"
            archive.writestr("packed/" + path.name + ".js", script)
    partial.replace(output)
finally:
    partial.unlink(missing_ok=True)
