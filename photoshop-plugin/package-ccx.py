import base64
import json
from pathlib import Path
import sys
import plistlib
import struct
import zipfile

output = Path(sys.argv[1])
entries = json.load(sys.stdin)
mac = entries.get("mac")
folder = "OCR-Bububbler-macOS/" if mac else ""
prefix = folder + "OCR-Bububbler/" if mac else ""
partial = output.with_suffix(output.suffix + ".part")


def universal(workers):
    # Mach-O fat header followed by two independently linked Go binaries.
    data = bytearray(struct.pack(">II", 0xCAFEBABE, 2) + bytes(40))
    for index, path in enumerate(workers):
        code = Path(path).read_bytes()
        magic, cpu, sub = struct.unpack_from("<III", code)
        if magic != 0xFEEDFACF or cpu != (0x01000007, 0x0100000C)[index]:
            raise ValueError("Invalid Mac architecture")
        data.extend(bytes(-len(data) % 16384))
        struct.pack_into(">IIIII", data, 8 + index * 20, cpu, sub, len(data), len(code), 14)
        data.extend(code)
    return data


def executable(archive, path, data):
    info = zipfile.ZipInfo(path)
    info.create_system = 3
    info.external_attr = 0o100755 << 16
    archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)


def add_mac(archive):
    base = Path(__file__).resolve().parent.parent / "macos"
    executable(archive, folder + "Install.command", (base / "Install.command").read_bytes())
    archive.write(base / "INSTALL.txt", folder + "INSTALL.txt")
    app = "OCR-Bububbler-Worker"
    contents = prefix + app + ".app/Contents/"
    uti = "ai.ilin.manhwa.ocr.session"
    info = {
        "CFBundleName": app, "CFBundleExecutable": app, "CFBundlePackageType": "APPL",
        "CFBundleIdentifier": "ai.ilin.manhwa.ocr.worker", "LSUIElement": True,
        "CFBundleShortVersionString": mac["version"], "CFBundleVersion": mac["version"],
        "LSMinimumSystemVersion": "14.0", "NSHighResolutionCapable": True,
        "CFBundleDocumentTypes": [{"CFBundleTypeName": "OCR-Bububbler session",
            "CFBundleTypeRole": "Viewer", "LSHandlerRank": "Owner", "LSItemContentTypes": [uti]}],
        "UTExportedTypeDeclarations": [{"UTTypeIdentifier": uti, "UTTypeConformsTo": ["public.data"],
            "UTTypeTagSpecification": {"public.filename-extension": ["ilinocr"]}}],
    }
    archive.writestr(contents + "Info.plist", plistlib.dumps(info))
    executable(archive, contents + "MacOS/" + app, universal(mac["workers"]))


try:
    with zipfile.ZipFile(partial, "w", zipfile.ZIP_DEFLATED, compresslevel=5) as archive:
        if mac:
            add_mac(archive)
        for name, path in entries["manifest"]:
            archive.write(path, prefix + name)
        for path in map(Path, entries["packed"]):
            name = json.dumps(path.name).encode("ascii")
            data = base64.b64encode(path.read_bytes())
            script = b"globalThis.ilinOcrResource(" + name + b",\"" + data + b"\");\n"
            archive.writestr(prefix + "packed/" + path.name + ".js", script)
    partial.replace(output)
finally:
    partial.unlink(missing_ok=True)
