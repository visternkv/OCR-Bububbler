// Only run on the unpacked test copy. No test hooks are shipped.
const fs = require("node:fs");
const path = require("node:path");
const out = process.env.ILIN_PANEL_DIR;
const script = fs.readFileSync(path.join(out,"engine.js"),"utf8").trimEnd();
if (!script.endsWith("})();")) throw new Error("Unexpected engine bundle format");
const hooks = script.slice(0,-5) + `
  globalThis.ilinTestKoreanWorker = offlineOcr.makeKoreanWorker;
  globalThis.ilinTestOcrSession = createOcrSession;
  globalThis.ilinTestOfflineOcr = offlineOcr;
  globalThis.ilinTestBubbleGroups = groupInBubbles;
  globalThis.ilinTestNearby = (canvas, spots, log) => retryNearby(canvas, spots, async box => {
    const {controller,session,language} = scan;
    log.push(box);
    return readPageSelection({source:canvas},box,{language,session,signal:controller.signal});
  },scan.controller.signal);
})();
`;
fs.writeFileSync(path.join(out,"engine-test-hooks.js"),hooks);
fs.writeFileSync(path.join(out,"test-workers.html"),fs.readFileSync(path.join(__dirname,"test.html"),"utf8").replace("./engine.js","./engine-test-hooks.js"));

