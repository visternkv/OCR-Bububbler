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
const mac = process.argv[2] === "--mac";
const output = resolve(process.argv[mac ? 3 : 2] ?? `${plugin.name}-${plugin.version}${mac ? "-macOS.zip" : ".ccx"}`);
const staging = await mkdtemp(join(tmpdir(), "ilin-uxp-"));

try {
  const go = process.env.GO_BINARY || "go";
  const cwd = join(here, "../windows-compat");
  const workers = [];
  for (const arch of mac ? ["amd64", "arm64"] : ["amd64"]) {
    const worker = join(staging, mac ? arch : plugin.name + "-Worker.exe");
    execFileSync(go, ["build", "-p", "3", "-buildvcs=false", "-trimpath",
      mac ? "-ldflags=-s -w" : "-ldflags=-s -w -H windowsgui", "-o", worker, "."], {
      cwd, stdio: "inherit",
      env: { ...process.env, GOOS: mac ? "darwin" : "windows", GOARCH: arch, CGO_ENABLED: "0" },
    });
    workers.push(worker);
  }
  // Resolve ONNX Runtime's generated module import at build time. A
  // file-backed WKWebView denies cross-origin dynamic imports in workers.
  const inlineRuntime = {
    name: "local-onnx",
    setup(builder) {
      builder.onLoad({ filter: /ort\.wasm\.min\.mjs$/ }, async ({ path }) => {
        const code = await readFile(path, "utf8");
        const dynamic = "import(/*webpackIgnore:true*/e)";
        if (!code.includes(dynamic)) throw new Error("Check the updated ONNX Runtime module loader");
        return { loader: "js", resolveDir: dirname(path),
          contents: 'import * as localORT from "./ort-wasm-simd-threaded.mjs";\n' +
            code.replace(dynamic, "Promise.resolve(localORT)") };
      });
    },
  };
  const bundle = { bundle: true, legalComments: "inline", logLevel: "warning" };
  await Promise.all([
    build({
      ...bundle, entryPoints: [join(source, "panel.mjs")], outfile: join(staging, "panel.js"),
      platform: "neutral", format: "cjs", target: "es2020", external: ["photoshop", "uxp", "os"],
    }),
    build({
      ...bundle, entryPoints: [join(source, "engine.mjs")], outfile: join(staging, "engine.js"),
      platform: "browser", format: "iife", target: "es2022",
      define: { "import.meta.url": "globalThis.location.href", MAC_BUILD: JSON.stringify(mac) },
    }),
    build({
      ...bundle, entryPoints: [join(site, "korean-ocr-worker.mjs")], outfile: join(staging, "korean-worker.js"),
      platform: "browser", format: "iife", target: "es2022",
      define: { "import.meta.url": JSON.stringify("https://ilin-ocr.invalid/korean-worker.js") },
      ...(mac && { format: "esm", plugins: [inlineRuntime], external: ["module", "worker_threads"] }),
    }),
    ...["index.html", "engine.html", "panel.css"].map(name => copyFile(join(source, name), join(staging, name))),
    copyFile(join(here, "manifest.json"), join(staging, "manifest.json")),
    copyFile(join(here, mac ? "../macos/INSTALL.txt" : "INSTALL.txt"), join(staging, "INSTALL.txt")),
  ]);

  await mkdir(dirname(output), { recursive: true });
  const manifest = [
    ...(mac ? [] : [[basename(workers[0]), workers[0]]]),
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
  if (mac) {
    const purego = execFileSync(go, ["list", "-m", "-f", "{{.Dir}}", "github.com/ebitengine/purego"], { cwd, encoding: "utf8" }).trim();
    manifest.push(["licenses/purego.txt", join(purego, "LICENSE")]);
  }
  manifest.push(...licenses.map(path => ["licenses/" + basename(path), path]));
  execFileSync("python3", [join(here, "package-ccx.py"), output], {
    input: JSON.stringify({ manifest, packed, mac: mac && { workers, version: plugin.version } }), stdio: ["pipe", "inherit", "inherit"],
  });
  console.log(output);
} finally {
  await rm(staging, { recursive: true, force: true });
}
