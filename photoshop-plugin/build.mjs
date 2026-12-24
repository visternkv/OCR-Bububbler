import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const here = dirname(fileURLToPath(import.meta.url));
const site = resolve(here, "../dist");
const source = join(here, "src");
const plugin = JSON.parse(await readFile(join(here, "manifest.json"), "utf8"));
const output = resolve(process.argv[2] ?? `${plugin.name}-${plugin.version}.ccx`);
const staging = await mkdtemp(join(tmpdir(), "ilin-uxp-"));

try {
  // The worker is used by the Windows installer for Photoshop 24.x/25.x.
  const worker = join(staging, `${plugin.name}-Worker.exe`);
  execFileSync(process.env.GO_BINARY || "go", ["build", "-p", "3", "-buildvcs=false", "-trimpath",
    "-ldflags=-s -w -H windowsgui", "-o", worker, "."], {
    cwd: join(here, "../windows-compat"), stdio: "inherit",
    env: { ...process.env, GOOS: "windows", GOARCH: "amd64", CGO_ENABLED: "0" },
  });
  const bundle = { bundle: true, legalComments: "inline", logLevel: "warning" };
  await Promise.all([
    build({
      ...bundle, entryPoints: [join(source, "panel.mjs")], outfile: join(staging, "panel.js"),
      platform: "neutral", format: "cjs", target: "es2020", external: ["photoshop", "uxp", "os"],
    }),
    build({
      ...bundle, entryPoints: [join(source, "engine.mjs")], outfile: join(staging, "engine.js"),
      platform: "browser", format: "iife", target: "es2022",
      define: { "import.meta.url": "globalThis.location.href" },
    }),
    build({
      ...bundle, entryPoints: [join(site, "korean-ocr-worker.mjs")], outfile: join(staging, "korean-worker.js"),
      platform: "browser", format: "iife", target: "es2022",
      define: { "import.meta.url": JSON.stringify("https://ilin-ocr.invalid/korean-worker.js") },
    }),
    ...["index.html", "engine.html", "panel.css"].map(name => copyFile(join(source, name), join(staging, name))),
    ...["manifest.json", "INSTALL.txt"].map(name => copyFile(join(here, name), join(staging, name))),
  ]);

  await mkdir(dirname(output), { recursive: true });
  const manifest = [
    [basename(worker), worker],
    ["worker.html", join(source, "worker.html")],
    ...["manifest.json", "index.html", "panel.css", "panel.js", "engine.html", "engine.js", "INSTALL.txt"].map(name => [name, join(staging, name)]),
    ["assets/ocr/tesseract.min.js", join(site, "assets/ocr/tesseract.min.js")],
    ["assets/ocr/tesseract.min.js.LICENSE.txt", join(site, "assets/ocr/tesseract.min.js.LICENSE.txt")],
    ["assets/vendor/fflate.js", join(site, "assets/vendor/fflate.js")],
  ];
  const ocr = join(site, "assets/ocr");
  const ppocr = join(ocr, "ppocr");
  const packed = [
    ...["worker.min.js", "tesseract-core-lstm.wasm.js", "tesseract-core-simd-lstm.wasm.js"].map(name => join(ocr, name)),
    ...["kor", "kor_vert", "jpn_best", "jpn_vert_best", "chi_sim", "chi_sim_vert"]
      .map(name => join(here, "ocr-models", name + ".traineddata.gz")),
    ...["jpn", "jpn_vert"].map(name => join(ocr, name + ".traineddata.gz")),
    ...["korean-dict.txt", "ch_PP-OCRv5_det_mobile.onnx", "korean_PP-OCRv5_rec_mobile.onnx",
      "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"].map(name => join(ppocr, name)),
    join(staging, "korean-worker.js"),
  ];
  const licenses = [
    ...["go-webview2.txt", "webviewloader.txt", "golang-sys.txt"].map(name => join(here, "licenses", name)),
    join(ocr, "worker.min.js.LICENSE.txt"),
    ...["ONNX-Runtime-LICENSE.txt", "ONNX-Runtime-ThirdPartyNotices.txt", "PaddleOCR-LICENSE.txt",
      "RapidOCR-LICENSE.txt", "SOURCES.txt"].map(name => join(ppocr, name)),
    ...["Tesseract.txt", "fflate.txt", "OCR-sources.txt"].map(name => join(here, "licenses", name)),
  ];
  manifest.push(...licenses.map(path => ["licenses/" + basename(path), path]));
  execFileSync("python3", [join(here, "package-ccx.py"), output], {
    input: JSON.stringify({ manifest, packed }), stdio: ["pipe", "inherit", "inherit"],
  });
  console.log(output);
} finally {
  await rm(staging, { recursive: true, force: true });
}
