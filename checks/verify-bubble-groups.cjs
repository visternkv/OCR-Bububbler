const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright-core");
const mac = process.env.ILIN_MAC === "1";
const { createServer } = require("node:http");
const { createReadStream, readFileSync, statSync } = require("node:fs");
const { extname, resolve } = require("node:path");

(async () => {
  const root = resolve(process.env.ILIN_PANEL_DIR || "/tmp/ilin-uxp-110-tests");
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
  const browser = mac ? await webkit.launch() : await chromium.launch({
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
    const resources = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("request", (request) => resources.push(request.url()));
    await page.goto(mac ? require("node:url").pathToFileURL(resolve(root,"test-workers.html")).href : origin + "/test-workers.html");
    await page.waitForFunction(() => messages.some(({kind}) => kind === "ready"));
    const run=async (mode)=>page.evaluate(async (mode)=>{
      const canvas=document.createElement("canvas"), width=canvas.width=686,height=canvas.height=1240;
      const ctx=canvas.getContext("2d");
      const paint=(cx,cy,rx,ry,rows,px,dy)=>{
        ctx.fillStyle="rgba(255,255,255,.96)";
        ctx.beginPath();ctx.ellipse(cx,cy,rx,ry,0,0,Math.PI*2);ctx.fill();
        ctx.lineWidth=3;ctx.strokeStyle="#e56f2e";
        for(let i=0;i<162;i++){
          const a=i*Math.PI/81;
          ctx.beginPath();ctx.moveTo(cx+rx*Math.cos(a),cy+ry*Math.sin(a));ctx.lineTo(cx+(rx+44)*Math.cos(a),cy+(ry+44)*Math.sin(a));ctx.stroke();
        }
        ctx.font='italic bold '+px+'px "Noto Sans CJK KR", sans-serif';
        ctx.textAlign="center";ctx.textBaseline="middle";
        ctx.fillStyle="black";ctx.strokeStyle="white";ctx.lineJoin="round";ctx.lineWidth=8;
        for (const [index,line] of rows.entries()){
          const y=cy+(index-(rows.length-1)/2)*dy;
          ctx.shadowColor="#db795c";ctx.shadowBlur=6;
          ctx.strokeText(line,cx,y);ctx.shadowBlur=0;ctx.fillText(line,cx,y);
        }
      };
      paint(239,333,191,188,["내가","이 자리에 오기까지","얼마나 구르고","자빠졌던가."],mode?38:41,mode?58:53);
      paint(393,952,205,190,["그것도","이제 안녕이다!"],mode?47:45,78);
      
      const fragment=(text,x,y,w,h)=>{
        const box={x,y,width:w,height:h};
        return {original:text,box,inkBoxes:[{box,original:text}],balloon:{narration:true}};
      };
      const pieces=[fragment("내가",195,232,85,42),
        fragment("이 자리에 오기까지\n얼마나 구르고\n자빠졌던가.",77,287,320,153),
        fragment("그것도",261,880,230,63),fragment("이제 안녕이다!",242,963,310,65)];
      const regrouped=ilinTestBubbleGroups(canvas,pieces);
      const contours=pieces.slice(2).map(spot=>({...spot,balloon:{closedContour:true,bounds:spot.box}}));
      if (ilinTestBubbleGroups(canvas,contours).length!==2) throw Error("Separate contours were merged");
      if (ilinTestBubbleGroups(canvas,[pieces[2],{...pieces[3],source:"layer"}]).length!==2)
        throw Error("Editable layer was merged");
      const blank=document.createElement('canvas');
      blank.width=width;blank.height=height;
      const unrelated=ilinTestBubbleGroups(blank,pieces);
      const pixels=ctx.getImageData(0,0,width,height);
      const bytes=fflate.deflateSync(pixels.data,{level:1});
      await simulate("start-scan",{language:"kor"});
      const result=await simulate("read-tile",{tile:{width,height},raster:{x:0,y:0,width,height,components:4},layers:[]},bytes);
      await simulate("end-scan");
      const options={name:"K.txt",resolution:72,style:{font:{family:"Arial",style:"Regular"},character:{size:null,width:80,height:100,tracking:0,leading:null}}};
      const read=async guides=>simulate("read-translation",{...options,guides},new TextEncoder().encode(
        "04. Сколько же мне пришлось вытерпеть и набить шишек, чтобы сейчас стоять здесь.\n05. Ты же пришёл сюда!\n06. Наконец-то!\n07. Ты же пришёл сюда!"
      ));
      const inserted=await read(result.spots.map((s,i)=>({...s,number:i+4})));
      const narrow=await read([{number:7,box:{x:445,y:940,width:26,height:68},firstWord:{fontSize:45}}]);
      return {result,regrouped,unrelated,inserted,narrow};
    },mode);
    for(const mode of [0,1]){
      const r=await run(mode);
      assert.equal(r.unrelated.length,4);
      assert.equal(r.regrouped.length,2);
      assert.equal(r.regrouped[0].original,"내가\n이 자리에 오기까지\n얼마나 구르고\n자빠졌던가.");
      assert.equal(r.regrouped[1].original,"그것도\n이제 안녕이다!");
      assert.equal(r.result.spots.length,2);
      assert.ok(r.result.spots[0].original.includes("내가"));
      assert.equal(r.inserted.lettering.length,2);
      for (const [i,item] of r.inserted.lettering.entries()){
        const {x,y,width,height}=item.box;
        assert.ok(Math.abs(x+width/2-[239,393][i])<5);
        assert.ok(Math.abs(y+height/2-[333,952][i])<5);
        assert.ok(width>300&&height>280);
      }
      const narrow=r.narrow.lettering[0].contents;
      assert.equal(narrow.replace(/\r/g," "),"Ты же пришёл сюда!");
      assert.ok(!narrow.split("\r").some(line=>line.length===1));
      console.log("PASS: two ray bubbles, four split OCR fragments become two paragraphs, narrow translation",JSON.stringify(narrow));
    }
    const motion = await page.evaluate(async () => {
      async function scan(word, size, shear, transparent, precise = false) {
        const canvas = document.createElement("canvas");
        const width = canvas.width = 309, height = canvas.height = 272;
        const ctx = canvas.getContext("2d");
        if (!transparent) {
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, width, height);
        }
        ctx.fillStyle = "#000";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = '900 ' + size + 'px "Noto Sans CJK KR", sans-serif';
        const m = ctx.measureText(word);
        const center = (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2;
        ctx.translate(154, 136);
        ctx.transform(.94, 0, -shear, 1, 0, 0);
        for (let offset = -30; offset <= 30; offset++) {
          ctx.globalAlpha = .25 / 60;
          ctx.fillText(word, 0, center + offset);
        }
        ctx.globalAlpha = 1;
        ctx.fillText(word, 0, center);
        const bytes = fflate.deflateSync(ctx.getImageData(0,0,width,height).data);
        const out = await simulate("read-tile", {tile:{width,height},precise,
          raster:{x:0,y:0,width,height,components:4},layers:[]},bytes);
        return out.spots;
      }
      await simulate("start-scan",{language:"kor"});
      try {
        return [await scan("커흠!",105,.12,false),await scan("커흡!",96,.16,false),
          await scan("커흡!",96,.16,true),await scan("커흠!",105,.12,false,true)];
      } finally { await simulate("end-scan"); }
    });
    for (const [i,expected] of ["커흠!","커흡!","커흡!","커흠!"].entries()) {
      assert.deepEqual(motion[i].map(s=>s.original),[expected]);
      assert.ok(motion[i][0].ink.width > 170 && motion[i][0].firstWord.inkHeight >= 75);
      assert.ok(motion[i][0].firstWord.inkHeight <= 110);
    }
    console.log("PASS: one word instead of two false dashes inside a motion-blurred glyph, on white, transparent and selected artwork");
    // Raster fixtures rendered locally with Gothic A1, Nanum Pen Script,
    // Gaegu and Nanum Brush Script. No fonts are fetched or bundled at runtime.
    const fixtures = [
      ["blurred-word", ["커흠!"]],
      ["blurred-word-wide", ["커흡!"]],
      // A tiny enclosed dot used to veto the entire second reading.
      // At other scales the first pass covers both rows but reads just one.
      ...["counter","white","tall","overlap"].map(variant => [
        "blurred-ray-" + variant, ["그 개고생도\n이제 안녕이다!"],
      ]),
      ["wavy-pen", ["너는 아무것도\n잘못하지 않았어", "내가 틀렸어\n정말 미안해!"]],
      ["joined-balloons", ["너는 아무것도\n잘못하지 않았어.", "내가 틀렸어."]],
      ["joined-brush", ["너는 아무것도\n잘못하지 않았어.", "내가 틀렸어."]],
    ];
    const letters = text => text.replace(/[\t .]/gu, "");
    await page.evaluate(() => simulate("start-scan", { language: "kor" }));
    for (const [name, expected] of fixtures) {
      const png = readFileSync(resolve(__dirname, "fixtures", name + ".png")).toString("base64");
      const {result,retry} = await page.evaluate(async ({png,name}) => {
        const image = new Image();
        image.src = "data:image/png;base64," + png;
        await image.decode();
        const { width, height } = image;
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        const bytes = fflate.deflateSync(ctx.getImageData(0, 0, width, height).data);
        const result = await simulate("read-tile", {
          tile: { width, height }, raster: { x: 0, y: 0, width, height, components: 4 }, layers: [],
        }, bytes);
        // Feed the original failure geometries to the real selection OCR.
        // This path must still work when page OCR fails to fix them first.
        const spot = (original,x,y,width,height) => {
          const box={x,y,width,height};
          return {source:"ocr",original,box,inkBoxes:[{box,original}],confidence:91};
        };
        const pairs = {
          "blurred-ray-counter":[spot("그 개고생도",396,253,340,71),spot(".",517,353,15,19)],
          "blurred-ray-white":[spot("그 개고생도",317,202,271,56),spot("이제 안녕이다!",282,264,352,77)],
          "blurred-word":[spot("-",397,205,34,8),spot("-",385,257,42,7)],
        };
        if (!pairs[name]) return {result};
        const log=[];
        const reread=await ilinTestNearby(canvas,pairs[name],log);
        return {result,retry:{log,txt:reread.map(s=>s.original),width,height}};
      }, {png,name});
      if (retry) {
        assert.equal(retry.log.length,1,name);
        assert.ok(retry.log[0].width < retry.width && retry.log[0].height < retry.height);
        assert.deepEqual(retry.txt.map(letters),expected.map(letters),name);
        console.log("PASS: one local OCR retry",name);
      }
      assert.equal(result.ocrError, false, name);
      assert.deepEqual(result.spots.map(s => letters(s.original)), expected.map(letters), name);
      if (name.startsWith("blurred-ray-")) {
        const [spot] = result.spots;
        assert.equal(spot.hangulRows.length, 2, name);
        assert.ok(spot.hangulRows[0].y < spot.hangulRows[1].y, name);
        const added = await page.evaluate(spot => simulate("read-translation", {
          name:"test.txt", resolution:72, guides:[{...spot,number:5}],
          style:{font:{family:"Arial",style:"Regular"},character:{size:null,width:80,height:100,tracking:0,leading:null}},
        }, new TextEncoder().encode("05. Одна реплика.\n06. Следующая.")), spot);
        assert.deepEqual(added.lettering.map(l=>[l.number,l.contents.replace(/\r/g," ")]),[[5,"Одна реплика."]],name);
      } else if (expected.length === 1) {
        assert.ok(result.spots[0].tightWord && result.spots[0].ink.width > 200, name);
        assert.ok(result.spots[0].firstWord.inkHeight > 95, name);
      } else assert.ok(result.spots[0].ink.y < result.spots[1].ink.y, name);
      console.log("PASS:", name, result.spots.map(s => s.original).join(" / ").replace(/\n/g," | "));
    }
    await page.evaluate(() => simulate("end-scan"));
    assert.deepEqual(errors,[]);
    assert.deepEqual(remote,[]);
  } finally {
    await browser.close();server.close();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
