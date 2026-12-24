// Integration test using the released panel and local worker.html. Only the
// Photoshop DOM, UXP file picker and the WebView2 window are substituted.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { basename, dirname, join } = require("node:path");
const { tmpdir } = require("node:os");
const { runInNewContext } = require("node:vm");
const { setTimeout: wait } = require("node:timers/promises");
const { chromium, webkit } = require("playwright-core");
const mac = process.env.ILIN_MAC === "1";
const { JSDOM } = require("jsdom");
const { zipSync, strToU8 } = require("fflate");

const panel = process.env.ILIN_PANEL_DIR;
const binary = process.env.ILIN_BRIDGE_TEST || join(dirname(panel), "session.test");
function entry(nativePath, directory = false) {
  return {
    nativePath, name: basename(nativePath),
    async createFile(name) { return entry(join(nativePath,name)); },
    async createFolder(name) { const sub=join(nativePath,name); await fs.mkdir(sub); return entry(sub,true); },
    async getEntries() { return (await fs.readdir(nativePath)).map(name=>entry(join(nativePath,name))); },
    async write(data) { await fs.writeFile(nativePath,Buffer.from(data)); },
    async read(options) {
      const bytes=await fs.readFile(nativePath);
      return options?.format === "binary" ? Uint8Array.from(bytes).buffer : bytes.toString();
    },
    async getMetadata(){return fs.stat(nativePath);},
    async delete(){return directory ? fs.rmdir(nativePath) : fs.unlink(nativePath);},
  };
}

async function test(browser,base,version) {
  const ctx=await browser.newContext();
  const page=await ctx.newPage();
  const remote=[], errors=[], actions=[];
  let starts=0, child, exited, queue=Promise.resolve(), destroy;
  const data=join(base,"Adobe","UXP","PluginsStorage","PHSP",version,"External","ai.ilin.manhwa.ocr","PluginData");
  const temp=join(base,"temp"+version);
  await fs.mkdir(data,{recursive:true});
  await fs.mkdir(temp);
  let file=entry(join(base,"перевод.txt"));
  await file.write("Комментарий без номера\n10. Держись!\n11. Другая реплика");
  // Use a test-only in-memory origin for managed browsers that disallow file URLs.
  const origin="https://ilin-test.invalid/";
  await ctx.route(/^https?:/,route=>{
    const url=route.request().url();
    const name=url.slice(origin.length);
    if(url.startsWith(origin)&&/^(worker\.html|engine\.js|assets\/vendor\/fflate\.js|assets\/ocr\/tesseract\.min\.js|packed\/[\w.-]+\.js)$/.test(name)){
      return route.fulfill({path:join(panel,name)});
    }
    remote.push(url);return route.abort();
  });
  page.on("pageerror",e=>errors.push(e));
  // Tesseract writes glyph statistics to stderr during normal recognition.
  page.on("console",m=>{if(m.type()==="error" && /refused|security policy|blocked|uncaught|failed to load/i.test(m.text()))errors.push(m.text());});
  await page.exposeFunction("emitWorkerMessage",msg=>{child.stdin.write(msg+"\n");});
  if (mac) await page.addInitScript(()=>{
    window.webkit = {messageHandlers:{ocr:{postMessage:msg=>window.emitWorkerMessage(msg)}}};
    window.deliver = msg=>window.ocrRequest(JSON.parse(msg));
  });
  else await page.addInitScript(()=>{
    Object.defineProperty(window.chrome,"webview",{value:{
      postMessage:msg=>window.emitWorkerMessage(msg),
      addEventListener:(kind,fn)=>{if(kind==="message")window.deliver=msg=>fn({data:msg});},
    }});
  });
  const shell={async openPath(marker,reason) {
    assert.equal(basename(marker),"start.ilinocr");
    assert.match(reason,/OCR-Bububbler/);
    starts++;
    child=spawn(binary,["-test.run","^TestLocalBridge$"],{env:{
      ...process.env, ILIN_BRIDGE_TEST_CONFIG:base,ILIN_BRIDGE_TEST_MARKER:marker,
    },stdio:["pipe","pipe","inherit"]});
    exited=new Promise(resolve=>child.once("exit",resolve));
    createInterface({input:child.stdout}).on("line",line=>{
      if (!line.startsWith("TO_ENGINE ")) {if(line!=="PASS") console.log(line);return;}
      const msg=line.slice(10), obj=JSON.parse(msg);
      if(obj.kind==="begin")actions.push(obj.action);
      queue=queue.then(()=>page.evaluate(s=>window.deliver(s),msg)).catch(e=>errors.push(e));
    });
    await page.goto(mac ? require("node:url").pathToFileURL(join(panel,"worker.html")).href : origin+"worker.html");
    return "";
  }};
  const uxp={
    host:{version}, shell, entrypoints:{setup(config){destroy=config.plugin.destroy;}},
    storage:{formats:{binary:"binary"},localFileSystem:{
      getDataFolder:async()=>entry(data,true),getTemporaryFolder:async()=>entry(temp,true),
      getFileForOpening:async()=>file,
    }},
  };
  const {window}=new JSDOM(await fs.readFile(join(panel,"index.html"),"utf8"),{url:"https://ilin.test/"});
  const {document}=window;
  const el=id=>document.getElementById(id);
  el("language").value="kor";el("first-number").value="10";
  const png = Buffer.from(await page.evaluate(()=>{
    const c=document.createElement("canvas");c.width=480;c.height=120;
    const g=c.getContext("2d");g.fillStyle="#fff";g.fillRect(0,0,c.width,c.height);
    g.font='46px "Noto Sans CJK KR", sans-serif';g.textAlign="center";g.fillStyle="#111";
    g.fillText("소름 끼친다.",240,75);
    return c.toDataURL().split(",")[1];
  }),"base64");
  let copies=0,closed=0,id=10;
  const meta='<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:a="urn:test" a:note="Сохранить"/></rdf:RDF>';
  const doc={id:1,width:960,height:620,resolution:144,meta,activeLayers:[],layers:[],
    async createLayerGroup({name}){
      const group={id:++id,name,kind:"group",layers:[]};this.layers.unshift(group);return group;
    },
    async duplicate(name,merge){
      copies++;assert.equal(merge,true);
      return {id:2,async crop(b){assert.deepEqual(Object.values(b),[90,30,570,150]);},
        saveAs:{async png(file){await file.write(png);}},async closeWithoutSaving(){closed++;}};
    },
  };
  function layerById(id){return doc.layers.flatMap(l=>[l,...(l.layers||[])]).find(l=>l.id===id);}
  const ps={
    constants:{LayerKind:{GROUP:"group",TEXT:"text"},ElementPlacement:{PLACEINSIDE:"inside"}},
    app:{version,activeDocument:doc,documents:[doc],fonts:[{postScriptName:"ArialMT",name:"Arial",family:"Arial"}]},
    core:{executeAsModal:async f=>f({reportProgress(){},hostControl:{async suspendHistory(){},async resumeHistory(){}}})},
    action:{addNotificationListener(){},async batchPlay([cmd]){
      const [target,ref]=cmd._target;
      if(target._property==="XMPMetadataAsUTF8"){
        if(cmd._obj==="get")return [{XMPMetadataAsUTF8:doc.meta}];
        doc.meta=cmd.to.XMPMetadataAsUTF8;
      }else if(target._property==="selection"){
        return [{selection:{left:{_value:90},top:{_value:30},right:{_value:570},bottom:{_value:150}}}];
      }else if(cmd._obj==="make"){
        const raw=cmd.using;
        assert.equal(raw.orientation._value,"horizontal");
        const layer={id:++id,kind:"text",raw,visible:true,x:0,y:0,
          async move(group,how){assert.equal(how,"inside");doc.layers.splice(doc.layers.indexOf(layer),1);group.layers.unshift(layer);layer.parent=group;},
          async translate(x,y){layer.x+=x;layer.y+=y;},
          get boundsNoEffects(){return {left:this.x,right:this.x+100,top:this.y,bottom:this.y+40};},
        };
        doc.layers.unshift(layer);doc.activeLayers=[layer];
      }else if(target._property==="textKey"){
        return [{textKey:layerById(ref._id).raw}];
      }else if(cmd._obj==="set"&&target._ref==="textLayer"){
        Object.assign(layerById(target._id).raw,cmd.to);
      }else throw Error("Unexpected command "+JSON.stringify(cmd));
      return [{}];
    }},
  };
  const status=()=>el("status").textContent;
  async function click(id,pattern){
    assert.ok(!el(id).disabled,id+" disabled: "+status());
    if(id==="precise-scan"){
      el("settings-toggle").click();
      document.querySelector('[data-binding="precise-scan"] .shortcut-key').click();
      const press = () => document.dispatchEvent(new window.KeyboardEvent("keydown",{code:"KeyD",key:"в",altKey:true,bubbles:true,cancelable:true}));
      assert.equal(press(),false);
      el("save-shortcuts").click();
      assert.equal(press(),false);
    }else el(id).click();
    for(let i=0; i<900 && el("import-translation").disabled; i++){
      await wait(50);
    }
    console.log(version,id,status());
    assert.match(status(),pattern);
  }
  try{
    runInNewContext(await fs.readFile(join(panel,"panel.js"),"utf8"),{
      window,document,localStorage:window.localStorage,
      require:name=>({photoshop:ps,uxp,os:{platform:()=>mac?"darwin":"win32"}})[name],
      Uint8Array,ArrayBuffer,DataView,setTimeout,clearTimeout,console,
    });
    assert.equal(document.querySelector("webview"),null);
    await click("import-translation",/Загружено реплик · 2/);
    assert.deepEqual(actions,["validate-translation"]);
    if(version.startsWith("24")){
      await click("precise-scan",/Добавлена реплика №10/);
      assert.equal(copies,1);assert.equal(closed,1);
      assert.deepEqual(await fs.readdir(temp),[]);
      assert.match(doc.meta,/Сохранить/);
      assert.match(doc.meta,/끼친다/);
      assert.equal(doc.layers[0].name,"AI · Номера");
      assert.equal(doc.layers[0].layers[0].raw.textKey,"10");
      assert.equal(doc.layers[0].layers[0].raw.textStyleRange[0].textStyle.size._value,960*.022/2);
      await click("insert-translation",/Вставлено реплик · 1/);
      const group=doc.layers[0];
      assert.equal(group.name,"AI · тайп");
      const raw=group.layers[0].raw;
      assert.equal(raw.textKey,"Держись!");
      assert.equal(raw.textStyleRange[0].textStyle.size._unit,"pointsUnit");
      assert.equal(raw.paragraphStyleRange[0].paragraphStyle.align._value,"center");
      await click("apply-type",/Назначено/);
      await click("insert-translation",/Вставлено реплик · 1/);
      assert.equal(group.layers.length,1);
      const white={_obj:"RGBColor",red:255,grain:255,blue:255};
      raw.textStyleRange[0].textStyle.color=white;
      const row=document.querySelector('.style-row[data-selected] [data-action="apply"]');
      assert.ok(row);
      row.click();
      for(let i=0;i<100 && el("import-translation").disabled;i++) await wait(25);
      assert.match(status(),/Назначено/);
      assert.deepEqual(raw.textStyleRange[0].textStyle.color,white);
      file=entry(join(base,"перевод.docx"));
      const makeWord = async bold => {
        const xml='<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>'+
          '<w:r><w:t>10. </w:t></w:r><w:r><w:rPr><w:rFonts w:ascii="SomeWordFont"/><w:b w:val="'+bold+'"/></w:rPr>'+
          '<w:t>Держи</w:t></w:r><w:r><w:t>сь!</w:t></w:r></w:p></w:body></w:document>';
        await file.write(zipSync({"word/document.xml":strToU8(xml)}));
        await click("import-translation",/Загружено реплик · 1/);
        await click("insert-translation",/Вставлено реплик · 1/);
      };
      await makeWord(1);
      assert.equal(group.layers.length,1);
      assert.equal(raw.textKey,"Держись!");
      assert.deepEqual(Array.from(raw.textStyleRange,r=>[r.from,r.to,r.textStyle.syntheticBold]),
        [[0,5,true],[5,8,false]]);
      for(const r of raw.textStyleRange){
        assert.equal(r.textStyle.fontPostScriptName,"ArialMT");
        assert.deepEqual(r.textStyle.color,white);
      }
      await makeWord(0);
      assert.ok(raw.textStyleRange.every(r=>!r.textStyle.syntheticBold));
      console.log("PASS: legacy arrow keeps white, mixed DOCX weights and Regular on reimport");
      assert.equal(actions.filter(a=>a==="read-tile").length,1);
    }
    assert.equal(starts,1);
    assert.deepEqual(errors,[]);
    assert.deepEqual(remote,[]);
    await destroy();
    assert.equal(await Promise.race([exited,wait(1000).then(()=>-1)]),0);
    assert.deepEqual(await fs.readdir(data),[]);
    console.log("PASS",version,actions);
  }finally{
    if(child&&child.exitCode==null)child.kill();
    window.close();await ctx.close();
  }
}

(async()=>{
  const base=await fs.mkdtemp(join(tmpdir(),"ilin-compat-test-"));
  const browser=mac ? await webkit.launch() : await chromium.launch({
    executablePath:"/usr/bin/chromium",
    args:["--no-sandbox","--disable-dev-shm-usage","--disable-background-networking"],
    env:{...process.env,XDG_CACHE_HOME:"/tmp/ilin-test-cache",XDG_CONFIG_HOME:"/tmp/ilin-test-config"},
  });
  try{
    for(const version of ["24.0.0","25.12.0"]) await test(browser,base,version);
  }finally{await browser.close();await fs.rm(base,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
