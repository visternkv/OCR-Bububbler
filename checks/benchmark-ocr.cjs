const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const { createServer } = require("node:http");
const { createReadStream, statSync } = require("node:fs");
const { extname, resolve } = require("node:path");

(async () => {
  const root = resolve(process.env.ILIN_PANEL_DIR);
  const server = createServer((request, response) => {
    const path = resolve(root, "." + new URL(request.url, "http://localhost").pathname);
    if (!path.startsWith(root + "/") || !statSync(path, {throwIfNoEntry:false})?.isFile()) {
      response.writeHead(404).end();
      return;
    }
    const type = extname(path) === ".html" ? "text/html" : "text/javascript";
    response.writeHead(200, {"Content-Type":type});
    createReadStream(path).pipe(response);
  });
  await new Promise((ready, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ready);
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch({
    executablePath: "/usr/bin/chromium",
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking"],
    env: { ...process.env, XDG_CACHE_HOME: "/tmp/ilin-test-cache", XDG_CONFIG_HOME: "/tmp/ilin-test-config" },
  });
  try {
    const context = await browser.newContext();
    const remote = [];
    await context.route(/^https?:/, (route) => {
      if (route.request().url().startsWith(origin + "/")) return route.continue();
      remote.push(route.request().url());
      return route.abort();
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));

    const html = require("node:fs").readFileSync(resolve(__dirname,"test.html"),"utf8");
    const version = JSON.parse(require("node:fs").readFileSync(resolve(root,"manifest.json"))).version;
    await page.route(origin + "/bench.html", route=>route.fulfill({contentType:"text/html",body:html.replace("resolve, 50","resolve, 1")}));
    await page.addInitScript(()=>{
      const NativeWorker=window.Worker;
      window.workers=0;
      window.Worker=class extends NativeWorker {constructor(...args) {super(...args);window.workers++;}};
    });
    await page.goto(origin+"/bench.html");
    await page.waitForFunction(()=>messages.some(m=>m.kind==="ready"));
    const data=await page.evaluate(async useCache=>{
      const measurements = [];
      const canvas=document.createElement("canvas");
      const width=canvas.width=588, height=canvas.height=609;
      const ctx=canvas.getContext("2d");
      function raster(text) {
        ctx.fillStyle="#fff";ctx.fillRect(0,0,width,height);
        ctx.strokeStyle="#647c86";ctx.lineWidth=3;
        ctx.stroke(new Path2D("M142 108 L344 99 L344 301 L306 303 L306 543 L41 555 L41 269 L142 264 Z"));
        ctx.fillStyle="#394852";ctx.font='38px "Noto Sans CJK KR", sans-serif';ctx.textAlign="center";
        ctx.fillText(text,242,221);ctx.fillText("어쩌면 나흘.",174,432);
      }
      async function read(text,precise=false){
        raster(text);
        const rect=precise?[170,147,146,111]:[0,0,width,height];
        const pixels=ctx.getImageData(...rect);
        const bytes=fflate.deflateSync(pixels.data,{level:1});
        const tile={width:rect[2],height:rect[3]};
        const start=performance.now();
        await simulate("start-scan",{language:"kor"});
        const result=await simulate("read-tile",{tile,precise,raster:{...tile,x:0,y:0,components:4},layers:[]},bytes);
        await simulate("end-scan");
        measurements.push({ms:Math.round(performance.now()-start),precise,text,words:result.spots.map(s=>s.original),workers:window.workers});
      }
      await read("사흘.");
      await read("하루.");
      await read("사흘.",true);
      await read("오늘.",true);
      await read("사흘.");
      const xml='<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+
        Array.from({length:1000},(_,i)=>"<w:p><w:r><w:t>"+(i+1)+". Мы вернёмся, когда закончится дождь.</w:t></w:r></w:p>").join("")+
        "</w:body></w:document>";
      const bytes=fflate.zipSync({"word/document.xml":new TextEncoder().encode(xml)});
      const name="chapter.docx", token="bench";
      const args={name,token,guides:Array.from({length:24},(_,i)=>({number:i+1,box:{x:0,y:0,width:190,height:94},recommendedSize:39})),
        style:{font:{family:"Arial",style:"Regular"},character:{size:null,leading:null,width:100,height:100,tracking:0}},resolution:72};
      await simulate("validate-translation",{name,token},bytes);
      const times=[];
      let first;
      for(let i=0;i<7;i++){
        const start=performance.now();
        const out=await simulate("read-translation",args,useCache?undefined:bytes);
        times.push(Math.round(performance.now()-start));
        if(out.lettering?.length!==24) throw new Error("Bad lettering count");
        first=out.lettering[0];
      }
      return {measurements,times,first};
    },version!=="1.2.0");
    assert.deepEqual(remote,[]);
    assert.deepEqual(errors,[]);
    for (const {text,precise,words} of data.measurements) {
      assert.deepEqual(words,precise ? [text] : [text,"어쩌면 나흘"]);
    }
    if (version!=="1.2.0") {
      assert.equal(data.measurements[0].workers, data.measurements.at(-1).workers);
    }
    console.log(JSON.stringify({version,...data}));
  } finally {
    await browser.close();
    server.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1});

