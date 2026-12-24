const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright-core");
const mac = process.env.ILIN_MAC === "1";
const { createServer } = require("node:http");
const { createReadStream, statSync } = require("node:fs");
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
    const result = await page.evaluate(async () => {
      const recognize = async (language, wording, {directKorean = false, vertical = false, faint = false, outlined = false} = {}) => {
        const canvas = document.createElement("canvas");
        canvas.width = vertical ? 480 : 940;
        canvas.height = vertical ? 600 : 370;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#3a2953";
        if (!outlined) ctx.fillRect(0, 0, canvas.width, canvas.height);
        const centerX = canvas.width / 2;
        const centerY = canvas.height / 2;
        ctx.fillStyle = faint ? "#f4ede4" : "#fff";
        ctx.beginPath();
        ctx.ellipse(centerX, centerY, vertical ? 83 : 285, vertical ? 248 : 130, 0, 0, Math.PI * 2);
        ctx.fill();
        const font = {kor:"Noto Sans CJK KR",chi_sim:"Noto Sans CJK SC",jpn:"Noto Sans CJK JP"}[language];
        ctx.fillStyle = faint ? "#626276" : "#151515";
        ctx.font = (vertical ? 34 : directKorean ? 52 : faint ? 29 : 46) + 'px "'+font+'", sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = directKorean ? "alphabetic" : "middle";
        if (vertical) {
          const letters = [...wording];
          for (const [index, char] of letters.entries()) {
            ctx.fillText(char, centerX, centerY + (index - (letters.length - 1) / 2) * 35);
          }
        } else if (outlined) {
          ctx.strokeStyle = "#e56f2e";
          ctx.lineWidth = 3;
          for (let index = 0; index < 110; index += 1) {
            const angle = index * 2 * Math.PI / 110;
            ctx.beginPath();
            ctx.moveTo(centerX + 284 * Math.cos(angle), centerY + 129 * Math.sin(angle));
            ctx.lineTo(centerX + 308 * Math.cos(angle), centerY + 150 * Math.sin(angle));
            ctx.stroke();
          }
          ctx.font = 'italic 38px "' + font + '", sans-serif';
          ctx.lineJoin = "round";
          ctx.lineWidth = 6;
          ctx.strokeStyle = "#f4cab9";
          for (const [index, line] of wording.split("\n").entries()) {
            const y = centerY + (index - 1) * 48;
            ctx.strokeText(line, centerX, y);
            ctx.fillText(line, centerX, y);
          }
        } else ctx.fillText(wording, centerX, directKorean ? 200 : centerY);
        const {width, height} = canvas;
        const pixels = ctx.getImageData(0,0,width,height).data;
        if (directKorean) {
          const worker = await globalThis.ilinTestKoreanWorker();
          try {
            return await new Promise((resolve, reject) => {
              const timer = setTimeout(() => reject(new Error("PP-OCR test timed out")), 45_000);
              worker.addEventListener("message", ({data}) => {
                clearTimeout(timer);
                if (data.error) reject(new Error(data.error));
                else resolve(data.lines);
              }, {once:true});
              worker.addEventListener("error", (error) => {
                clearTimeout(timer);
                reject(new Error(error.message));
              }, {once:true});
              worker.postMessage({id:1,width,height,pixels},[pixels.buffer]);
            });
          } finally {
            worker.terminate();
          }
        }
        const bytes = fflate.deflateSync(pixels, {level:1});
        await simulate("start-scan", {language});
        try {
          return await simulate("read-tile", {
            tile:{width,height}, raster:{x:0,y:0,width,height,components:4}, layers:[]
          }, bytes);
        } finally {
          await simulate("end-scan");
        }
      };
      const box = {x:30,y:30,width:230,height:110};
      const options = {
        guides: [{number:10, box, recommendedSize:36},{number:11, box, recommendedSize:36}],
        resolution:72,
        style: {
          font: { family:"Arial", style:"Regular" },
          character: { size:null, leading:null, tracking:0, width:100, height:100 }
        }
      };
      const encode = text => new TextEncoder().encode(text);
      const source = [
        "10. Первая строка.",
        "11. Дождь идёт.",
      ];
      const textFile = {...options,name:"translation.txt"};
      const wordFile = {...options,name:"translation.docx"};
      const loadedCount = await simulate("validate-translation", {name:textFile.name}, encode(source.join("\n")));
      const cached = {...textFile,token:1};
      const miss = await simulate("read-translation", cached);
      const restored = await simulate("read-translation", cached, encode(source.join("\n")));
      const afterReload = await simulate("read-translation", cached);
      const invalid = await simulate("validate-translation",{name:cached.name,token:2},encode("Комментарий"))
        .then(()=>null,error=>error.message);
      const afterInvalid = await simulate("read-translation", cached);
      const sameName = {...cached,token:3};
      await simulate("validate-translation", sameName, encode("10. Обновление."));
      const replaced = await simulate("read-translation",sameName);
      const stale = await simulate("read-translation",cached);
      const cache = {miss, restored, afterReload, invalid, afterInvalid, replaced, stale};
      const resultTxt = await simulate("read-translation", textFile, encode([
        "Заголовок", "09. До страницы.", source[0], "Комментарий без номера", source[1],
        "12. Другая страница.", "Ещё один комментарий",
      ].join("\n")));
      const compact = { ...options.style, character: { ...options.style.character, width:55, size:14.5, leading:15 } };
      const expanded = { ...options.style, character: { ...compact.character, width:160, upper:true } };
      const styled = await simulate("read-translation", {
        ...textFile, resolution:144, style:expanded,
        guides:[{number:10, box}, {number:11, box, layoutStyle:compact}],
      }, encode("10. Тихо идёт дождь\n11. Тихо идёт дождь"));
      const sizeChecks = [];
      for (const resolution of [72,144,300]) {
        const scale = resolution/72;
        const big = { ...box, width:1000, height:800 };
        const small = { ...box, width:45, height:20 };
        const guides = [
          {number:41,box:big,recommendedSize:18*scale},
          {number:42,box:big,recommendedSize:38*scale},
          {number:43,box:small,recommendedSize:3*scale},
          {number:44,box:big,recommendedSize:50*scale}
        ];
        const args = {...textFile, resolution, guides};
        const mixed = encode("44. Да\n42. Нет\n41. А\n43. Длинная реплика в маленьком баббле.");
        const sizes = async (config, bytes=mixed) => (await simulate("read-translation",config,bytes))
          .lettering.map(item=>Math.round(item.fontSize/scale*1000)/1000);
        const native = [25,27,8,83].map((size,i)=>({
          ...guides[i], firstWord:{fontSize:size*scale}
        }));
        const measured = {...args,guides:native,style:{...args.style,autoSize:{min:32,max:36}}};
        const legacy = native.map(guide=>({...guide,layoutStyle:{...compact,followOriginal:true}}));
        sizeChecks.push({
          resolution,
          native:await sizes(measured),
          legacy:await sizes({...measured,guides:legacy}),
          large:await sizes({...measured,guides:[native.at(-1)]}),
          fixed:await sizes({...measured,style:compact}),
          manual:await sizes({...measured,guides:[{...native[0],layoutStyle:compact}]}),
          standard:await sizes(args),
          fitted:await sizes({...args,referenceSize:14.5*scale}),
          partial:await sizes({...args,guides:[{...guides[0],layoutStyle:compact},...guides.slice(1)]},
            encode("42. Нет\n43. Длинная фраза")),
          missingFirst:await sizes(args,encode("43. Длинная фраза\n42. Да")),
        });
      }
      const withoutNumbers = await simulate("read-translation", textFile, encode("Заголовок\nРеплика без номера"))
        .then(() => null, error => error.message);
      const duplicate = await simulate("read-translation", textFile, encode("10. Первая\nКомментарий\n10. Повтор"))
        .then(() => null, error => error.message);
      const para = (line, properties = "") => "<w:p>"+properties+"<w:r><w:t>"+line+"</w:t></w:r></w:p>";
      const content = [para("Заголовок"), para(source[0]), para("Комментарий без номера"), para(source[1]), para("Конец")].join("");
      const xml = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+content+"</w:body></w:document>";
      const resultDocx = await simulate("read-translation", wordFile, fflate.zipSync({"word/document.xml":encode(xml)}));
      const withoutNumbersDocx = await simulate("read-translation", wordFile, fflate.zipSync({
        "word/document.xml":encode(xml.replace(content,para("Заголовок")+para("Реплика без номера"))),
      })).then(() => null, error => error.message);
      const numberProperties = '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="4"/></w:numPr></w:pPr>';
      const listParagraphs = [
        para("Заголовок"), para("До страницы.",numberProperties), para(source[0].slice(4),numberProperties),
        para("Комментарий между репликами"), para(source[1].slice(4),numberProperties), para("После страницы.",numberProperties),
      ].join("");
      const listedDoc = xml.replace(content,listParagraphs);
      const w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
      const numberList = '<w:numbering '+w+'><w:abstractNum w:abstractNumId="3"><w:lvl w:ilvl="0"><w:start w:val="9"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="4"><w:abstractNumId w:val="3"/></w:num></w:numbering>';
      const resultListDocx = await simulate("read-translation", {...options,name:"translation.docx"}, fflate.zipSync({
        "word/document.xml":encode(listedDoc), "word/numbering.xml":encode(numberList)
      }));
      const run = (text,format="") => '<w:r><w:rPr><w:rFonts w:ascii="Arial"/>'+format+
        '</w:rPr><w:t xml:space="preserve">'+text+'</w:t></w:r>';
      const normal = '<w:b w:val="0"/>';
      const styles = '<w:styles '+w+'><w:style w:type="paragraph" w:styleId="Base"><w:rPr><w:b/></w:rPr></w:style>'+
        '<w:style w:type="paragraph" w:styleId="Loud"><w:basedOn w:val="Base"/></w:style>'+
        '<w:style w:type="character" w:styleId="Em"><w:rPr><w:b/></w:rPr></w:style></w:styles>';
      const timed = '<w:p><w:pPr><w:pStyle w:val="Loud"/></w:pPr>'+run("10. ",normal)+run("Сейчас!")+'</w:p>'+
        '<w:p>'+run("11.  ","<w:b/>")+run("Слово  ")+run("слово",'<w:rStyle w:val="Em"/>')+
        run("  снова")+ '<w:r><w:br/></w:r>'+run("12. Тихо",normal)+'</w:p>';
      const styledWord = { ...wordFile, token:65, guides:[10,11,12].map(number=>({number, box:{...box,width:84,height:190}})),
        style:{...options.style,character:{...options.style.character,size:22,bold:true}} };
      await simulate("validate-translation",styledWord,fflate.zipSync({
        "word/document.xml":encode(xml.replace(content,timed)), "word/styles.xml":encode(styles)
      }));
      const wordLayers = (await simulate("read-translation",styledWord)).lettering;
      const stepped = document.createElement("canvas");
      stepped.width = 588;
      stepped.height = 609;
      const brush = stepped.getContext("2d");
      brush.fillStyle = "#fff";
      brush.fillRect(0,0,588,609);
      brush.strokeStyle = "#647c86";
      brush.lineWidth = 3;
      brush.stroke(new Path2D("M142 108 L344 99 L344 301 L306 303 L306 543 L41 555 L41 269 L142 264 Z"));
      brush.fillStyle = "#394852";
      brush.font = '38px "Noto Sans CJK KR", sans-serif';
      brush.textAlign = "center";
      brush.fillText("사흘.",242,221);
      brush.fillText("어쩌면 나흘.",174,432);
      function crop(x,y,width,height,precise) {
        return simulate("read-tile", {tile:{width,height},raster:{x:0,y:0,width,height,components:4},layers:[],precise},
          fflate.deflateSync(brush.getImageData(x,y,width,height).data));
      }
      await simulate("start-scan",{language:"kor"});
      const joined = await crop(0,0,588,609,false);
      const focused = await crop(170,147,146,111,true);
      const blank = await crop(400,300,100,80,true);
      await simulate("end-scan");
      const sizedOCR = [];
      for (const scan of [joined,focused]) {
        const word = scan.spots[0].firstWord;
        const guide = {...scan.spots[0],number:10};
        for (const height of [100,125]) {
          const style = {...options.style,character:{...options.style.character,height}};
          const {lettering:[item]} = await simulate("read-translation",{
            ...textFile,style,guides:[guide]
          },encode("10. Три дня."));
          brush.font = item.fontSize + 'px "Arial", sans-serif';
          const glyph = brush.measureText("Н");
          const visible = (glyph.actualBoundingBoxAscent+glyph.actualBoundingBoxDescent)*height/100;
          sizedOCR.push({original:word.inkHeight,visible,fromOriginal:item.fromOriginal});
        }
      }
      return {
        sizedOCR, wordLayers,
        joined, focused, blank, cache, sizeChecks, resultTxt, styled, resultDocx, resultListDocx, withoutNumbers, withoutNumbersDocx, duplicate, loadedCount,
        korean:await recognize("kor","소름 끼친다."),
        koreanOutlined:await recognize("kor","내가\n이 자리에 오기까지\n얼마나 구르고",{outlined:true}),
        koreanFaint:await recognize("kor","문을 닫고 기다려 줘.",{faint:true}),
        chinese:await recognize("chi_sim","别担心，我们一起回去。",{faint:true}),
        japanese:await recognize("jpn","大丈夫、きっと間に合うよ。",{faint:true}),
        chineseVertical:await recognize("chi_sim","明天早上在车站见",{vertical:true}),
        japaneseVertical:await recognize("jpn","明日はきっと晴れるよ",{vertical:true}),
        directKorean:await recognize("kor","소름 끼친다.",{directKorean:true}),
      };
    });
    const JapaneseBackup = await page.evaluate(async () => {
      const text = "明日は晴れるよ";
      const canvas = document.createElement("canvas");
      canvas.width = 480;
      canvas.height = 130;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.fillStyle = "#111";
      ctx.font = '43px "Noto Sans CJK JP"';
      ctx.fillText(text, 24, 83);
      const image = new Uint8Array(await (await new Promise(resolve => canvas.toBlob(resolve))).arrayBuffer());
      const session = ilinTestOcrSession(undefined,"jpn",1,ilinTestOfflineOcr);
      try {
        const result = await session.recognize("jpn_best",image,{tessedit_pageseg_mode:"7"},()=>{});
        return result.data.text;
      } finally {
        await session.close();
      }
    });
    const fallbackOrder = await page.evaluate(async () => {
      const original = globalThis.Tesseract;
      const calls = [];
      let hasText = false;
      globalThis.Tesseract = {
        async createWorker(language) {
          return {
            async recognize() {
              calls.push(language);
              const found = hasText || language === "jpn_best";
              return {data:{text:found ? "明日" : "", confidence:found ? 97 : 0}};
            },
            async terminate() {},
          };
        },
      };
      const session = ilinTestOcrSession(undefined,"jpn",1,{emptyLineFallbacks:{jpn:"jpn_best"}});
      try {
        const read = mode => session.recognize("jpn",new Uint8Array(),{tessedit_pageseg_mode:mode},()=>{});
        await read("7"); // Blank line: retry with the supplementary model.
        await read("11"); // Page-level sparse pass: use only the primary model.
        hasText = true;
        await read("7"); // Keep a successful primary reading.
        return calls;
      } finally {
        await session.close();
        globalThis.Tesseract = original;
      }
    });
    const normalize = text => text.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu,"");
    assert.deepEqual(errors, []);
    assert.equal(result.joined.spots.length,2,JSON.stringify(result.joined));
    assert.equal(result.joined.spots[0].original,"사흘.");
    assert.deepEqual(result.focused.spots.map(spot=>spot.original),["사흘."]);
    assert.deepEqual(result.focused.spots[0].box,{x:0,y:0,width:146,height:111});
    assert.deepEqual(result.blank.spots,[]);
    const expected = {
      koreanOutlined:"이 자리에 오기까지 얼마나 구르고",
      korean:"소름 끼친다",koreanFaint:"문을 닫고 기다려 줘",
      chinese:"别担心我们一起回去",japanese:"大丈夫きっと間に合うよ",
      chineseVertical:"明天早上在车站见",japaneseVertical:"明日はきっと晴れるよ",
    };
    for (const [test, phrase] of Object.entries(expected)) {
      const scan = result[test];
      const actual = scan.spots.map(spot => spot.original).join("");
      console.log(test, JSON.stringify(actual));
      assert.equal(scan.ocrError,false,test);
      assert.ok(normalize(actual).includes(normalize(phrase)),test + ": " + JSON.stringify(scan.spots));
    }
    assert.equal(result.loadedCount,2);
    for (const {original,visible,fromOriginal} of result.sizedOCR) {
      assert.ok(fromOriginal && original>=2);
      assert.ok(Math.abs(visible-.7*original)<=1.5,JSON.stringify({original,visible}));
    }
    console.log("PASS: scanned and precise OCR, measured glyphs",result.sizedOCR);
    for (const {resolution, standard, fitted, partial, missingFirst, native, legacy, large, fixed, manual} of result.sizeChecks) {
      assert.deepEqual(native,[17.5,18.9,15.5,19.5]);
      assert.deepEqual(legacy,native);
      assert.deepEqual(large,[58.1]);
      assert.deepEqual(fixed,[14.5,14.5,14.5,14.5]);
      assert.deepEqual(manual,[14.5]);
      assert.deepEqual(standard,[18,20,16,20],resolution+" ppi: always compare to the first bubble");
      assert.deepEqual(fitted.slice(1),[16.5,12.5,16.5]);
      assert.deepEqual(partial,[16.5,12.5]);
      assert.ok(Math.abs(missingFirst[0]-missingFirst[1]-2)<.001);
      console.log("PASS",resolution,"ppi, 70% of original + two-point tolerance (pt)",native);
    }
    const {miss, restored, afterReload, invalid, afterInvalid, replaced, stale} = result.cache;
    assert.deepEqual(miss,{needsFile:true});
    assert.deepEqual(stale,miss);
    assert.deepEqual(afterReload,restored);
    assert.match(invalid,/нет пронумерованных реплик/u);
    assert.deepEqual(afterInvalid,restored);
    assert.deepEqual(restored.lettering,result.resultTxt.lettering);
    assert.deepEqual(replaced.lettering.map(layer=>layer.contents),["Обновление."]);
    const [wide, narrow] = result.styled.lettering;
    assert.equal(wide.fontSize,29);
    assert.equal(narrow.fontSize,29);
    assert.ok(wide.contents.split("\r").length > narrow.contents.split("\r").length);
    assert.equal(narrow.contents,"Тихо идёт дождь");
    assert.equal(normalize(JapaneseBackup),"明日は晴れるよ");
    assert.deepEqual(fallbackOrder,["jpn","jpn_best","jpn","jpn"]);
    assert.ok(result.directKorean.some(line => normalize(line.text) === "소름끼친다"),JSON.stringify(result.directKorean));
    assert.equal(result.resultTxt.otherLines,2);
    assert.deepEqual(result.resultTxt.lettering.map(layer=>layer.number),[10,11]);
    assert.match(result.withoutNumbers,/нет пронумерованных реплик/u);
    assert.match(result.withoutNumbersDocx,/нет пронумерованных реплик/u);
    assert.match(result.duplicate,/встречается дважды/u);
    assert.deepEqual(result.resultTxt.lettering.map(layer=>layer.contents.replace(/\r/g," ")),
      ["Первая строка.", "Дождь идёт."]);
    for (const docx of [result.resultDocx, result.resultListDocx]) {
      assert.deepEqual(result.resultTxt.lettering,docx.lettering.map(({weights,...item})=>item));
      for (const item of docx.lettering) assert.deepEqual(item.weights,[{from:0,to:item.contents.length,bold:false}]);
    }
    const [loud, mixed, quiet] = result.wordLayers;
    assert.deepEqual(loud.weights,[{from:0,to:loud.contents.length,bold:true}]);
    assert.deepEqual(quiet.weights,[{from:0,to:quiet.contents.length,bold:false}]);
    assert.ok(mixed.contents.includes("\r"));
    assert.deepEqual(mixed.weights.map(({from,to,bold})=>[mixed.contents.slice(from,to).trim(),bold]),
      [["Слово",false],["слово",true],["снова",false]]);
    console.log("PASS: DOCX number removal, explicit and inherited weights, cache and wrapped mixed runs");
    assert.equal(result.resultListDocx.otherLines,2);
    assert.ok(resources.some(url => url.endsWith("/packed/korean-worker.js.js")));
    assert.deepEqual(remote,[]);
    console.log("Passed: bundled Korean, Simplified Chinese and Japanese OCR, vertical columns, PP-OCR, and staged numbered TXT/DOCX import, and no external HTTP requests.");
  } finally {
    await browser.close();
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode=1; });
