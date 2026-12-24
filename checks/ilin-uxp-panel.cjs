const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { JSDOM } = require("jsdom");
const { inflateSync } = require("fflate");
const mac = process.env.ILIN_MAC === "1";
const folder = process.env.ILIN_PANEL_DIR || join(__dirname, "../photoshop-plugin/src");
const html = readFileSync(join(folder, "index.html"), "utf8");
const script = process.env.ILIN_PANEL_DIR
  ? readFileSync(join(folder, "panel.js"), "utf8")
  : require("esbuild").buildSync({
      entryPoints: [join(folder, "panel.mjs")], bundle: true, write: false,
      platform: "neutral", format: "cjs", target: "es2020", external: ["photoshop", "uxp", "os"],
    }).outputFiles[0].text;
const dom = new JSDOM(html,{url:"https://ilin.test/"});
const { window } = dom, { document } = window;
const manifest = JSON.parse(readFileSync(join(process.env.ILIN_PANEL_DIR || join(__dirname, "../photoshop-plugin"), "manifest.json"), "utf8"));
assert.equal(manifest.name, "OCR-Bububbler");
assert.equal(manifest.entrypoints[0].label.default, manifest.name);
assert.equal(document.title, manifest.name);
assert.equal(manifest.id, "ai.ilin.manhwa.ocr");
assert.equal(manifest.entrypoints[0].id, "ilin-ocr");
const el = id => document.getElementById(id);
const activeProject = (doc = document) => doc.querySelector('.project-header[data-current]').parentNode.getAttribute("data-project");
for (const id of ["types-tab", "text-tab", "template-row", "template", "configure"])
  assert.equal(el(id), null, id+" must be removed");
assert.deepEqual(Array.from(el("workspace").children, node => node.id),
  ["text-pane", "status", "recognized-label", "recognized-scroll", "types-pane"]);
const project = id => document.querySelector('[data-project="'+id+'"]');
const styleRow = (folder, id) => project(folder).querySelector(':scope > .project-content > [data-style="'+id+'"]');
const headerAction = (id, name) => project(id).querySelector('.project-header [data-action="'+name+'"]').click();
assert.equal(el("apply-type").textContent.trim(), "Назначить тип");
assert.equal(el("insert-translation").getAttribute("variant"),"cta");
assert.equal(el("insert-type"),null);
assert.equal(el("precise-scan").textContent.trim(),"Точный скан");
el("first-number").value = "10";
el("language").value = "kor";
const engine = document.createElement("webview");
const createElement = document.createElement.bind(document);
document.createElement = (tag, ...args) => tag === "webview" ? engine : createElement(tag, ...args);

let nextID = 20;
let selectedFile;
let exportedProject;
let doc;
let notify;
let expectedNumbers = [10, 11];
const histories = [];
const captures = [];
const warnings = [];
const requests = [];
const translationBytes = [];
const reflows = [];
let parsedTranslation;
let moves = 0, tempFolders = 0, deletedFolders = 0;
const nativeDocs = [];
const source = { id: 5, name: "Фон", kind: "pixel", visible: true, opacity: 100, parent: null };
const nativeText = { id: 7, name: "Оригинал", kind: "text", visible: true, opacity: 100, parent: null,
  boundsNoEffects: {left:51,top:30,right:147,bottom:57},
  textItem:{contents:"그리고", characterStyle:{size:28}} };
const originals = [source, nativeText];

function addLayer(data, parent = null) {
  const layer = Object.assign({ id: ++nextID, visible: true, opacity: 100, parent }, data);
  layer.delete = async () => detach(layer);
  layer.translate = async (dx,dy) => {
    layer.x += dx;
    layer.y += dy;
  };
  layer.move = (near, placement) => {
    moves++;
    detach(layer);
    if (placement === "placeInside") {
      near.layers.unshift(layer);
      layer.parent = near;
    } else {
      const list = near.parent?.layers ?? doc.layers;
      assert.ok(placement === "placeBefore" || placement === "placeAfter");
      list.splice(list.indexOf(near) + (placement === "placeAfter" ? 1 : 0), 0, layer);
      layer.parent = near.parent;
    }
  };
  (parent?.layers ?? doc.layers).unshift(layer);
  return layer;
}
function detach(layer) {
  const list = layer.parent?.layers ?? doc.layers;
  list.splice(list.indexOf(layer), 1);
}
function makeDocument(id, layers = [...originals], meta = JSON.stringify({copyright:"preserve me"})) {
  return {
    id,width:360,height:260,resolution:72,layers,meta,activeLayers:[],
    async createLayerGroup({name}) {
      const parent = this.layers[0]?.kind === "group" ? this.layers[0] : null;
      return addLayer({name,kind:"group",layers:[]},parent);
    },
    async createTextLayer({name,contents,position,fontSize,textColor}) {
      if (textColor) {
        assert.ok(textColor instanceof SolidColor);
        assert.deepEqual(textColor.rgb,{red:207,green:47,blue:141});
      }
      const layer=addLayer({name,x:position.x,y:position.y,kind:"text",
        textItem:{
          contents,characterStyle:{size:fontSize},paragraphStyle:{},isPointText:!name.includes(" · "),
          async convertToPointText() { this.isPointText = true; },
        }});
      Object.defineProperty(layer,"boundsNoEffects",{
        get() {
          const lines = layer.textItem.contents.split("\r");
          const px = layer.textItem.characterStyle.size;
          return {left:layer.x,top:layer.y-px,right:layer.x+Math.max(...lines.map(l=>l.length))*px*.45,bottom:layer.y+(lines.length-1)*px*1.2};
        }
      });
      return layer;
    }
  };
}
const savedText = [
  {original:"그리고",box:{x:36,y:22,width:125,height:55},ink:{x:51,y:30,width:96,height:27},recommendedSize:28,firstWord:{fontSize:28}},
  {original:"비가 온다",box:{x:151,y:142,width:163,height:86},ink:{x:168,y:150,width:90,height:36},recommendedSize:34,firstWord:{inkHeight:34}},
];
const files = {
  binary: "binary",
  localFileSystem: {
    async getTemporaryFolder() {
      return { async createFolder() {
        tempFolders++;
        const children = [];
        return {
          async createFile() {
            const file={
              async write(bytes) { this.data = bytes; },
              async read() { return this.data; },
              async delete() { children.splice(children.indexOf(file),1); },
            };
            children.push(file);
            return file;
          },
          async getEntries() { return [...children]; },
          async delete() { assert.equal(children.length,0); deletedFolders++; }
        };
      } };
    },
    async getFileForSaving(name,{ types }) {
      assert.ok(name.endsWith(".json"));
      assert.deepEqual(Array.from(types), ["json"]);
      return { async write(data) {exportedProject = data;} };
    },
    async getFileForOpening({ types }) {
      if (types[0]==="json") return {
        async getMetadata() { return { size: exportedProject.length }; },
        async read() { return exportedProject; },
      };
      assert.deepEqual(Array.from(types), mac ? ["txt","docx"] : ["txt;*.docx"], "The native picker has one filter for both formats");
      return selectedFile;
    },
  }
};
class SolidColor { rgb={}; }
const ps = {
  constants:{LayerKind:{GROUP:"group",TEXT:"text"},ElementPlacement:{PLACEBEFORE:"placeBefore",PLACEAFTER:"placeAfter",PLACEINSIDE:"placeInside"},Justification:{CENTER:"center"},
    Orientation:{HORIZONTAL:"horizontal",VERTICAL:"vertical"},TextCase:{ALLCAPS:"allCaps",NORMAL:"normal"}},
  app:{ SolidColor,get activeDocument(){return doc;},documents:nativeDocs, fonts:[
    {postScriptName:"ArialMT",family:"Arial", name:"Arial"},
    {postScriptName:"MangaTemple",family:"Manga Temple", name:"Manga Temple"},
    {postScriptName:"Test-Bold",family:"Тест",name:"Тест жирный",style:"Bold"},
  ] },
  action:{
    async batchPlay(commands) {
      const [cmd] = commands;
      if (cmd._obj==="select") {
        const all = doc.layers.flatMap(layer=>[layer, ...(layer.layers || [])]);
        return commands.map(item=>{
          const layer = all.find(layer=>layer.id===item._target[0]._id);
          assert.ok(layer);
          doc.activeLayers = item.selectionModifier ? [...doc.activeLayers,layer] : [layer];
          return {};
        });
      }
      assert.equal(cmd._target[1]._id,doc.id);
      if (cmd._obj==="get") return [{XMPMetadataAsUTF8:doc.meta}];
      assert.equal(cmd.to._obj,"XMPMetadataAsUTF8");
      doc.meta=cmd.to.XMPMetadataAsUTF8;
      return [{}];
    },
    addNotificationListener(events,cb){if(events.includes("select")) notify=cb;},
  },
  core:{
    async executeAsModal(task,{commandName}) {
      const context = {isCancelled: false, reportProgress() {}, hostControl:{
        async suspendHistory({documentID}) {
          assert.equal(documentID,doc.id);
          return doc.layers.map(layer => [layer,layer.visible]);
        },
        async resumeHistory(restore,commit) {
          histories.push({name:commandName,commit});
          if (!commit) for (const [layer,visibility] of restore) layer.visible=visibility;
        },
      }};
      return task(context);
    }
  },
  imaging:{
    async getPixels(options) {
      captures.push({options,visible:doc.layers.filter(l=>l.visible).map(l=>l.name)});
      if(doc.id===110){
        const data = new Uint8Array(require("node:crypto").randomBytes(1200*1000*4));
        return {sourceBounds:options.sourceBounds, imageData:{
          width:1200,height:1000,components:4,getData:async()=>data,dispose(){ captures.at(-1).disposed=true; },
        }};
      }
      const data=Uint8Array.of(255,255,255,255,16,12,9,255,0,0,0,0,208,54,32,128);
      return {sourceBounds:{left:options.sourceBounds.left+3,top:options.sourceBounds.top+2}, imageData:{
        width:2,height:2,components:4,getData:async()=>data,dispose(){ captures.at(-1).disposed=true; },
      }};
    },
  },
};
const uxp={
  entrypoints:{setup(config){ assert.ok(config.panels["ilin-ocr"]); }},
  storage:{formats:{binary:"binary"},localFileSystem:files.localFileSystem},
  xmp:{XMPMeta:class {
    static registerNamespace(){}
    constructor(raw){this.payload = raw ? JSON.parse(raw) : {};}
    getProperty(ns,key){return {value:this.payload[key]};}
    setProperty(ns,key,value){this.payload[key] = value;}
    serialize(){return JSON.stringify(this.payload);}
  }},
};
let waiting;
engine.postMessage = message => {
  const send = fields => {
    const event = new window.MessageEvent("message",{data:{channel:message.channel,id:message.id,...fields}});
    Object.defineProperty(event,"source",{value:engine});
    setTimeout(()=>window.dispatchEvent(event),0);
  };
  if (message.kind==="hello") send({kind:"ready"});
  if (message.kind==="begin") waiting={...message,parts:[]};
  if (message.kind==="chunk") waiting.parts.push(Buffer.from(message.data,"base64"));
  if (message.kind!=="run") return;
  const request = waiting;
  const bytes = Buffer.concat(request.parts);
  requests.push(request.action);
  assert.equal(request.bytes,bytes.length);
  if (request.action==="read-tile") {
    if (request.data.precise) {
      const {width,height,left}=request.data.tile;
      if (request.data.layers.length) {
        assert.equal(bytes.length,0);
        const box = {x:0,y:0,width,height};
        const {original,ink} = request.data.layers[0];
        send({kind:"result",value:{spots:[{original,ink,box}],ocrError:false}});
        return;
      }
      const ink={x:3,y:4,width:width-6,height:height-8};
      assert.equal(request.data.raster.x,3);
      send({kind:"result",value:{spots:left>200 ? [] : [{original:"사흘.",ink,
        box:{x:0,y:0,width,height},confidence:98}],ocrError:false}});
      return;
    }
    if (doc.height > 1800) {
      if (doc.id===116) {
        // Upper tile only saw a counter. The full row was read on the
        // lower tile, so both sets of coordinates must be put on the page.
        const y = 1720 - request.data.tile.top;
        const dot = {x:184,y:y+62,width:9,height:7};
        const first = {x:60,y,width:210,height:42};
        const second = {x:36,y:y+51,width:268,height:45};
        const next = {x:64,y:y+270,width:194,height:43};
        const paragraph = {x:36,y,width:268,height:96};
        const spots = request.data.tile.top ? [
          {original:"그 개고생도\n이제 안녕이다!",box:paragraph,ink:paragraph,hangulRows:[first,second],confidence:94},
          {original:"다음 문장",box:next,ink:next,confidence:95},
        ] : [{original:".",box:dot,ink:dot,confidence:98}];
        send({kind:"result",value:{spots,ocrError:false}});
        return;
      }
      if (doc.id===110) assert.equal(inflateSync(bytes).length,1200*1000*4);
      const y = 1820 - request.data.tile.top;
      const box = {x:60,y,width:100,height:30};
      const spot = {original:"경계의 글자",box,ink:box,confidence:95};
      send({kind:"result",value:{spots:request.data.tile.top && doc.id===104 ? [] : [spot],ocrError:false}});
      return;
    }
    assert.equal(request.data.raster.x,3);
    assert.equal(request.data.layers.length,1);
    assert.equal(request.data.layers[0].original,"그리고");
    assert.deepEqual([...inflateSync(bytes).slice(4,8)],[16,12,9,255]);
    const spots = doc.simulatedSpots ?? (doc.id === 106 ? Array.from({length:12},(_,index)=>{
      const box = {x:40,y:10 + index * 20,width:150,height:16};
      return {original:"대사 " + (index + 1),box,ink:box,recommendedSize:14};
    }) : savedText);
    send({kind:"result",value:{spots,ocrError:false}});
  } else if (request.action==="validate-translation" || request.action==="read-translation") {
    const {token} = request.data;
    if (request.action==="read-translation") translationBytes.push(bytes.length);
    if (request.data.referenceSize) reflows.push(request.data.referenceSize);
    if (!bytes.length && parsedTranslation?.token!==token) {
      send({kind:"result",value:{needsFile:true}});
      return;
    }
    const text = !bytes.length ? parsedTranslation.text : new Map(bytes.toString("utf8").split("\n").flatMap(line => {
      const match = line.match(/^(\d+)\.\s+(.+)$/u);
      return match ? [[Number(match[1]), match[2]]] : [];
    }));
    if (bytes.length && text.size) parsedTranslation = {token,text};
    if (request.action==="validate-translation") {
      send(text.size ? {kind:"result",value:text.size}
        : {kind:"error",message:"В файле нет пронумерованных реплик."});
      return;
    }
    assert.deepEqual(Array.from(request.data.guides, guide=>guide.number), expectedNumbers);
    const lettering = request.data.guides.filter(guide => text.has(guide.number)).map(guide=>{
      const fromOriginal = doc.useOriginal && (!guide.layoutStyle || guide.layoutStyle.followOriginal);
      return {number:guide.number,box:guide.box,contents:text.get(guide.number),fromOriginal,
        fontSize:fromOriginal ? (guide.firstWord.fontSize ?? guide.firstWord.inkHeight)*.7
          : guide.layoutStyle?.character?.size != null ? guide.layoutStyle.character.size * request.data.resolution / 72
            : doc.testSizes?.[guide.number] ?? 24};
    });
    send({kind:"result",value:{lettering,withoutText:request.data.guides.length-lettering.length,otherLines:text.size-lettering.length}});
  } else send({kind:"result",value:null});
};
const legacyKeys = JSON.stringify([
  [JSON.stringify(["base","thought"]),"Alt+8"],
  [JSON.stringify(["dog","shout"]),"Alt+8"],
  ["cancel","F9"]
]);
window.localStorage.setItem("ilin.ocr.shortcuts.v1", legacyKeys);
runInNewContext(script,{
  document,window,localStorage:window.localStorage,require:name=>({photoshop:ps,uxp,os:{platform:()=>mac?"darwin":"win11"}})[name],AbortController,Uint8Array,ArrayBuffer,DataView,
  setTimeout,clearTimeout, console:{warn(...args){warnings.push(args);},error(...args){warnings.push(args);}},
});
const status = () => el("status").textContent;
async function until(check) {
  for(let i=0;i<250;i++){if(check())return;await new Promise(r=>setTimeout(r,20));}
  assert.fail(status());
}
async function press(id,message) {
  el(id).click();
  await until(()=>status().includes(message) && !el("import-translation").disabled);
}
function keydown(code, options={}, target=document) {
  const event=new window.KeyboardEvent("keydown", {bubbles:true,cancelable:true,code,...options});
  target.dispatchEvent(event);
  return event.defaultPrevented;
}
function setKey(id, code, options={}) {
  const row=Array.from(document.querySelectorAll(".shortcut-row")).find(r=>r.getAttribute("data-binding")===id);
  row.querySelector(".shortcut-key").click();
  assert.ok(keydown(code, options));
  assert.equal(row.querySelector(".shortcut-key").getAttribute("aria-pressed"),"false");
}
function file(text, name = "translation.txt") {
  const bytes = Buffer.from(text);
  return {name,async getMetadata(){return {size:bytes.length}},async read(){return bytes;}};
}

function openDocument(page) {
  doc = page;
  nativeDocs.splice(0, nativeDocs.length, doc);
  notify();
}

function setFirst(number) {
  el("first-number").value = String(number);
  el("first-number").dispatchEvent(new window.Event("input"));
}

function choose(id,value) {
  const picker = el(id);
  assert.ok(Array.from(picker.querySelectorAll("sp-menu-item"), item=>item.getAttribute("value")).includes(value),id);
  picker.value = value;
  picker.dispatchEvent(new window.Event("change"));
}

function center(layer) {
  const {left,top,right,bottom}=layer.boundsNoEffects;
  return [(left+right)/2,(top+bottom)/2];
}

const groupNamed = name => doc.layers.find(layer => layer.name === name);
const numbersInLabels = group => group.layers.map(layer=>layer.textItem.contents).sort();

function assertPhraseOrder(numbers) {
  const { translationIds } = JSON.parse(JSON.parse(doc.meta).numbering);
  const owned = new Set(Object.values(translationIds));
  const layers = groupNamed("AI · тайп").layers.filter(layer => owned.has(layer.id));
  assert.deepEqual(layers.map(layer => layer.id), numbers.map(number => translationIds[number]),
    "Translation layers must run from the lowest number at the top to the highest at the bottom");
}

(async()=>{
  assert.equal(el("scan").disabled,true);
  assert.equal(el("insert-translation").disabled,true);
  assert.ok(el("recognized"));
  assert.equal(el("number"),null);
  assert.deepEqual(Array.from(el("language").querySelectorAll("sp-menu-item"), item => item.getAttribute("value")),
    ["kor","chi_sim","jpn"]);
  el("settings-toggle").click();
  assert.equal(document.querySelector('[data-binding="position-2"] .shortcut-key').textContent,"Alt+8");
  assert.equal(document.querySelector('[data-binding="position-3"] .shortcut-key').textContent,"Задать");
  assert.equal(document.querySelector('[data-binding="cancel"] .shortcut-key').textContent,"F9");
  assert.equal(window.localStorage.getItem("ilin.ocr.shortcuts.v1"),legacyKeys);
  if(mac){
    setKey("import-translation","KeyI",{metaKey:true,altKey:true});
    assert.equal(document.querySelector('[data-binding="import-translation"] .shortcut-key').textContent,"Cmd+Option+I");
  }
  setKey("import-translation","KeyI",{altKey:true});
  setKey("scan","KeyR",{ctrlKey:true,shiftKey:true});
  setKey("insert-translation","F6");
  setKey("apply-type","F7");
  setKey("cancel","F10");
  assert.equal(el("style-keys-title").textContent, "Закрепленный шаблон");
  assert.equal(el("style-keys").children.length, 10);
  setKey("position-3","Digit2",{altKey:true});
  setKey("position-10","Digit0",{altKey:true});
  el("save-shortcuts").click();
  assert.ok(!keydown("F6") && !keydown("F7"),"Unavailable commands are ignored");
  assert.ok(!keydown("KeyI",{altKey:true,repeat:true}));
  assert.ok(!keydown("KeyI",{altKey:true,isComposing:true}));
  assert.ok(!keydown("KeyI",{altKey:true},el("first-number")));
  assert.ok(!keydown("KeyI",{altKey:true},el("language")));
  assert.ok(!keydown("KeyI",{altKey:true},el("manual-text")));

  selectedFile = file("09. До страницы.\nЗаметка редактора\n11. Идёт дождь.\n10. Привет!\n12. Другая страница.");
  assert.ok(keydown("KeyI",{key:"ш",altKey:true}));
  assert.ok(!keydown("KeyI",{altKey:true}),"Ignore commands while busy");
  await until(()=>status().includes("Загружено реплик · 4") && !el("import-translation").disabled);
  assert.deepEqual(requests,["validate-translation"],"The translation loads without an open PSD and never starts OCR");
  assert.equal(captures.length,0);
  assert.equal(el("insert-translation").disabled,true);

  openDocument(makeDocument(100));
  setFirst(10);
  assert.equal(el("insert-translation").disabled,false);
  await press("insert-translation","Сначала распознайте эту страницу");
  assert.equal(captures.length,0,"Inserting without guides must not run OCR");
  assert.equal(groupNamed("AI · Номера"),undefined);
  assert.equal(groupNamed("AI · тайп"),undefined);
  assert.deepEqual(requests,["validate-translation"]);
  assert.equal(warnings.length,1);
  warnings.length=0;

  const getPixels = ps.imaging.getPixels;
  let releaseSnapshot;
  ps.imaging.getPixels = options => new Promise(resolve => { releaseSnapshot = () => resolve(getPixels(options)); });
  el("scan").click();
  await until(()=>Boolean(releaseSnapshot));
  assert.ok(keydown("F10"));
  ps.imaging.getPixels = getPixels;
  releaseSnapshot();
  await until(()=>!el("import-translation").disabled);
  assert.match(status(),/отменено/);
  assert.equal(el("cancel").hidden,true);
  assert.equal(groupNamed("AI · Номера"),undefined);
  captures.length=0;
  assert.ok(keydown("",{key:"К",ctrlKey:true,shiftKey:true}),"Russian fallback when UXP does not send code");
  await until(()=>status().includes("Пронумеровано баблов · 2") && !el("import-translation").disabled);
  const labels = groupNamed("AI · Номера");
  assert.deepEqual(numbersInLabels(labels),["10","11"]);
  assert.equal(captures[0].disposed,true);
  assert.equal(groupNamed("AI · тайп"),undefined,"OCR does not insert a loaded translation");
  const state = JSON.parse(doc.meta);
  assert.equal(state.copyright,"preserve me");
  assert.equal(JSON.parse(state.numbering).guides.length,2);

  assert.ok(keydown("F6"));
  await until(()=>status().includes("Вставлено реплик · 2") && !el("import-translation").disabled);
  assert.match(status(),/Строки вне страницы · 2/);
  assert.deepEqual(translationBytes,[0],"An insertion reuses the parsed translation");
  const oldTranslation = groupNamed("AI · тайп");
  assert.equal(oldTranslation.layers.length,2);
  assertPhraseOrder([10,11]);
  const first = oldTranslation.layers.find(layer=>layer.name.startsWith("10"));
  assert.equal(first.textItem.contents,"Привет!");
  assert.equal(first.textItem.paragraphStyle.justification,"center");
  assert.equal(first.kind,"text");
  assert.equal(first.textItem.isPointText,true);

  // Reopening a PSD from an older installer reuses its numbered guides and layers.
  labels.name = "ILIN · Номера";
  oldTranslation.name = "ИИ тайп";
  first.textItem.characterStyle.size = 18;
  first.textItem.isPointText = false;
  openDocument(makeDocument(101, doc.layers, doc.meta));
  el("first-number").value = "1";
  const translation = addLayer({name:"AI · тайп",kind:"group",layers:[]});
  const existingArtwork = addLayer({name:"Моя правка",kind:"pixel"},translation);
  selectedFile = file("10. Новый перевод.\n11. Дождь.\n12. Другая страница.", "translation.DOCX");
  const beforeImport = requests.length;
  await press("import-translation","Загружено реплик · 3");
  assert.equal(first.textItem.contents,"Привет!","Import does not place translated layers.");
  assert.deepEqual(requests.slice(beforeImport),["validate-translation"]);
  assert.equal(captures.length,1);
  await press("insert-translation","Вставлено реплик · 2");
  assert.equal(groupNamed("ILIN · Номера"),undefined);
  assert.equal(groupNamed("AI · Номера"),labels);
  assert.equal(el("first-number").value,"10");
  assert.equal(groupNamed("ИИ тайп"),undefined);
  assert.equal(translation.layers.length,3);
  assertPhraseOrder([10,11]);
  assert.ok(translation.layers.includes(existingArtwork));
  assert.ok(translation.layers.includes(first));
  assert.equal(first.textItem.contents,"Новый перевод.");
  assert.equal(first.textItem.characterStyle.size,18);
  assert.equal(first.textItem.isPointText,true);
  assert.equal(captures.length,1,"Saved guides are reused without OCR.");
  parsedTranslation=null;
  await press("insert-translation","Вставлено реплик · 2");
  assert.deepEqual(translationBytes.slice(-2),[0,(await selectedFile.getMetadata()).size],"Recover from an engine reload");

  setFirst(12);
  expectedNumbers = [12,13];
  selectedFile = file("11. До страницы.\n12. Обновлённый перевод.\n13. После дождя.\n14. Другая страница.");
  await press("import-translation","Загружено реплик · 4");
  await press("insert-translation","Вставлено реплик · 2");
  assert.deepEqual(numbersInLabels(labels),["12","13"]);
  assertPhraseOrder([12,13]);
  assert.equal(translation.layers.length,3,"Renumbering does not duplicate text layers");
  assert.equal(first.textItem.contents,"Обновлённый перевод.");
  assert.match(first.name,/^12 /);
  assert.equal(captures.length,1);
  assert.equal(doc.layers.filter(layer=>layer.name==="AI · тайп").length,1);

  const beforeRescan=labels.layers.map(l=>l.id);
  await press("scan","Пронумеровано баблов · 2");
  assert.deepEqual(labels.layers.map(l=>l.id),beforeRescan,"Unchanged markers keep their Photoshop IDs");
  assert.deepEqual(captures[1].visible.sort(),["Оригинал","Фон"].sort());
  assert.equal(labels.visible,true);
  assert.equal(translation.visible,true);
  assert.equal(labels.layers.length,2,"A new scan does not duplicate markers");
  assert.ok(doc.layers.includes(source) && doc.layers.includes(nativeText));

  const requestCount = requests.length;
  const second = translation.layers.find(layer=>layer.name.startsWith("13"));
  const third = await doc.createTextLayer({name:"Моя реплика",contents:"Сторонняя",position:{x:35,y:50},fontSize:20});
  const locked = await doc.createTextLayer({name:"Закрыта",contents:"Закрыта",position:{x:10,y:20},fontSize:20});
  locked.locked=true;
  const selected = [first,second,labels.layers[0],source,locked];
  doc.activeLayers=selected;
  notify();
  assert.equal(el("types-pane").hidden,false);
  assert.equal(el("text-pane").hidden,false);
  assert.equal(el("recognized-scroll").hidden,false);
  const previousPhrases = el("recognized").textContent;
  assert.match(el("selection").textContent,/Выделено текстов · 2/);
  assert.deepEqual(Array.from(el("projects").querySelectorAll(".project-header .project-name"),item=>item.textContent),
    ["Без папки","ЛитРес стандарт","Сестра","Пёс","ВБИ"]);
  assert.equal(el("projects").querySelectorAll(".project").length, 5);
  assert.equal(project("base").querySelector(".project-name").textContent,"Без папки");
  project("base").querySelector(".project-toggle").click();
  assert.ok(project("base").querySelector(".project-content").hidden);
  project("dog").querySelector(".project-toggle").click();
  assert.equal(activeProject(), "dog");
  assert.equal(el("current-project").textContent,"Пёс");
  assert.equal(project("base").querySelector('[data-action="pin"]').getAttribute("aria-pressed"), "true");
  headerAction("dog","pin");
  assert.equal(activeProject(),"dog");
  assert.equal(project("dog").querySelector('[data-action="pin"]').getAttribute("aria-pressed"),"true");
  assert.equal(document.querySelectorAll('[data-action="pin"][aria-pressed="true"]').length,1);
  project("sister").querySelector(".project-toggle").click();
  assert.equal(activeProject(),"sister");
  assert.ok(keydown("Digit0",{altKey:true}));
  assert.match(status(),/Позиция 10.*свободна/);
  assert.equal(activeProject(),"sister");
  assert.ok(keydown("Digit2",{altKey:true}));
  await until(()=>status().includes("Назначено «Крики» · 2") && !el("import-translation").disabled);
  assert.ok(styleRow("dog","shout").hasAttribute("data-selected"));
  assert.equal(JSON.parse(JSON.parse(doc.meta).numbering).layerTypes[first.id].type,"shout");
  assert.ok(keydown("F7"));
  await until(()=>!el("import-translation").disabled);
  console.log("PASS: shortcuts for import, OCR, insert, type assignment and positions in a pinned project");
  styleRow("dog","shout").querySelector(".style-select").click();
  assert.ok(styleRow("dog","shout").hasAttribute("data-selected"));
  const originalText = [first.textItem.contents,second.textItem.contents];
  const originalColors = [{rgb:{red:255,green:255,blue:255}},{rgb:{red:201,green:182,blue:213}}];
  for (const [i,layer] of [first,second].entries()) {
    layer.textItem.characterStyle.color=originalColors[i];
    layer.textItem.characterStyle.font="ArialMT";
    layer.textItem.characterStyle.horizontalScale=55;
    layer.effects={stroke:true};
  }
  const historyLength=histories.length;
  styleRow("dog","shout").querySelector('[data-action="apply"]').click();
  await until(()=>status().includes("Назначено «Крики» · 2") && !el("import-translation").disabled);
  assert.equal(histories.length,historyLength+1);
  assert.ok(histories.at(-1).commit);
  assert.deepEqual(doc.activeLayers.map(layer=>layer.id),selected.map(layer=>layer.id));
  for(const layer of [first,second]) {
    assert.equal(layer.textItem.characterStyle.font,"MangaTemple");
    assert.equal(layer.textItem.characterStyle.horizontalScale,80);
    assert.equal(JSON.parse(JSON.parse(doc.meta).numbering).layerTypes[layer.id].type,"shout");
  }
  assert.equal(first.textItem.characterStyle.size,18);
  for (const [i,layer] of [first,second].entries()) {
    assert.equal(layer.textItem.characterStyle.color,originalColors[i]);
    assert.deepEqual(layer.effects,{stroke:true});
  }
  for (const layer of [third,locked,labels.layers[0]]) assert.equal(layer.textItem.characterStyle.font,undefined);
  assert.equal(requests.length,requestCount);

  // Exercise the editable template, including changing the default and selecting a Photoshop font.
  headerAction("dog","copy");
  assert.ok(!keydown("Digit2",{altKey:true}),"No style shortcuts inside the editor");
  el("template-name").value="Мой тайтл";
  el("add-type").click();
  const newType = el("edit-type").value;
  el("type-name").value="Шёпот героя";
  el("font-search").value="Тест";
  el("font-search").dispatchEvent(new window.Event("input"));
  choose("font","Test-Bold");
  el("width").value="0";
  el("save-template").click();
  assert.equal(el("editor").hidden,false);
  assert.match(el("editor-status").textContent,/Ширина/);
  el("width").value="88";
  el("height").value="110";
  el("size").value="15,5";
  el("leading").value="20";
  el("tracking").value="-35";
  el("italic").checked=true;
  el("upper").checked=true;
  el("color").value="#aabbcc";
  choose("initial-type",newType);
  el("save-template").click();
  assert.equal(el("editor").hidden,true);
  const customId = activeProject();
  assert.equal(el("insert-type"),null);
  const saved = JSON.parse(window.localStorage.getItem("ilin.lettering.templates.v1"));
  assert.equal(saved.active,customId);
  assert.equal(saved.pinned,"dog");
  assert.equal(saved.templates[0].types.find(type=>type.id===newType).font,"Test-Bold");
  const reopened = new JSDOM(html,{url:"https://ilin.test/"});
  reopened.window.localStorage.setItem("ilin.lettering.templates.v1",JSON.stringify(saved));
  const hotkeyStorage = "ilin.ocr.shortcuts.v2";
  reopened.window.localStorage.setItem(hotkeyStorage, window.localStorage.getItem(hotkeyStorage));
  runInNewContext(script,{
    document:reopened.window.document,window:reopened.window,
    require:name=>({photoshop:{...ps,action:{...ps.action,addNotificationListener(){}}},uxp,os:{platform:()=>mac?"darwin":"win11"}})[name],
    AbortController,Uint8Array,ArrayBuffer,DataView,setTimeout,clearTimeout,console,
  });
  assert.equal(activeProject(reopened.window.document),customId);
  const fresh = reopened.window.document;
  assert.equal(fresh.querySelector('[data-project="dog"] [data-action="pin"]').getAttribute("aria-pressed"),"true");
  assert.equal(fresh.getElementById("scan").getAttribute("aria-keyshortcuts"),"Control+Shift+R");
  fresh.getElementById("settings-toggle").click();
  assert.equal(fresh.querySelector('[data-binding="scan"] .shortcut-key').textContent,"Ctrl+Shift+R");
  fresh.querySelector('[data-binding="scan"] .shortcut-clear').click();
  fresh.getElementById("save-shortcuts").click();
  assert.equal(fresh.getElementById("scan").getAttribute("aria-keyshortcuts"),null);
  assert.ok(!new Map(JSON.parse(reopened.window.localStorage.getItem(hotkeyStorage))).has("scan"));
  assert.equal(new Map(JSON.parse(reopened.window.localStorage.getItem(hotkeyStorage))).get("apply-type"),"F7");
  assert.equal(reopened.window.document.querySelector(".style-row[data-selected]").getAttribute("data-style"),newType);
  await until(()=>reopened.window.document.getElementById("selection").textContent.includes("Крики"));
  reopened.window.close();
  headerAction(customId,"pin");
  assert.equal(styleRow(customId,"shout").querySelector(".style-number").textContent, "3");
  const moveStyle = (id,key) => keydown(key,{key},styleRow(customId,id).querySelector(".style-grip"));
  assert.ok(moveStyle("shout","ArrowUp"));
  assert.equal(styleRow(customId,"thought").querySelector(".style-number").textContent, "3");
  assert.ok(keydown("Digit2",{altKey:true}));
  await until(()=>status().includes("Назначено «Мысли» · 2") && !el("import-translation").disabled);
  assert.equal(JSON.parse(JSON.parse(doc.meta).numbering).layerTypes[first.id].type,"thought");
  assert.ok(moveStyle("shout","ArrowDown"));
  assert.ok(keydown("Digit2",{altKey:true}));
  await until(()=>status().includes("Назначено «Крики» · 2") && !el("import-translation").disabled);
  assert.equal(JSON.parse(JSON.parse(doc.meta).numbering).layerTypes[first.id].type,"shout");
  styleRow(customId,newType).querySelector(".style-select").click();
  console.log("PASS: old bindings migrate once, same shortcut applies new occupant of position 3, order restored");
  headerAction(customId,"edit");
  el("remove-type").click();
  el("cancel-edit").click();
  assert.ok(styleRow(customId,newType).hasAttribute("data-selected"));
  doc.resolution=144;
  const beforeCenters=[center(first),center(second)];
  styleRow(customId,newType).querySelector('[data-action="apply"]').click();
  await until(()=>status().includes("Назначено «Шёпот героя» · 2") && !el("import-translation").disabled);
  for (const [i,layer] of [first,second].entries()) {
    const s=layer.textItem.characterStyle;
    assert.equal(s.color,originalColors[i]);
    assert.deepEqual([s.font,s.fauxItalic,s.horizontalScale,s.verticalScale,s.size,s.tracking,s.leading],
      ["Test-Bold",true,88,110,31,-35,40]);
  }
  console.log("PASS: arrow applies font, scale, spacing and weight, retaining each layer's own color");
  await press("apply-type","Назначено «Шёпот героя» · 2");
  for (const [index, layer] of [first,second].entries()) {
    assert.ok(center(layer).every((coord,axis)=>Math.abs(coord-beforeCenters[index][axis])<.25));
  }
  assert.deepEqual([first.textItem.contents,second.textItem.contents],originalText);
  for (const layer of [first,second]) {
    const style=layer.textItem.characterStyle;
    assert.equal(style.size,31);
    assert.equal(style.font,"Test-Bold");
    assert.equal(style.horizontalScale,88);
    assert.equal(style.verticalScale,110);
    assert.equal(style.tracking,-35);
    assert.equal(style.leading,40);
    assert.equal(style.useAutoLeading,false);
    assert.equal(style.fauxItalic,true);
    assert.equal(style.capitalization,"allCaps");
    assert.deepEqual(style.color.rgb,{red:170,green:187,blue:204});
  }
  doc.activeLayers=[second];
  notify();
  project("vbi").querySelector(".project-toggle").click();
  styleRow("vbi","thought").querySelector(".style-select").click();
  choose("reply-color","#4d4d4d");
  await press("apply-type","Назначено «Мысли» · 1");
  assert.deepEqual(second.textItem.characterStyle.color.rgb,{red:77,green:77,blue:77});
  assert.equal(first.textItem.characterStyle.font,"Test-Bold");
  assert.match(status(),/Нет шрифта WildWordsRus/);
  assert.equal(requests.length,requestCount);
  styleRow(customId,newType).querySelector(".style-select").click();
  assert.equal(el("recognized").textContent,previousPhrases);
  assert.equal(el("current-project").textContent,"Мой тайтл");
  assert.equal(el("workspace").hidden,false);
  setFirst(20);
  expectedNumbers=[20,21];
  selectedFile=file("20. Тише.\n21. Теперь понятно.");
  await press("import-translation","Загружено реплик · 2");
  await press("insert-translation","Вставлено реплик · 2");
  assert.equal(first.textItem.contents,"Тише.");
  assert.equal(first.textItem.characterStyle.font,"Test-Bold");
  assert.equal(second.textItem.characterStyle.font,"ArialMT");
  assertPhraseOrder([20,21]);
  assert.equal(JSON.parse(JSON.parse(doc.meta).numbering).layerTypes[second.id].type,"thought");
  assert.equal(captures.length,2);

  const beforeInvalid = requests.length;
  selectedFile = {name:"cover.png",getMetadata(){assert.fail("Reject an unsupported file before inspection");}};
  await press("import-translation","Выберите файл TXT или DOCX.");
  assert.equal(requests.length,beforeInvalid);
  selectedFile = file("Текст без номера.");
  await press("import-translation","В файле нет пронумерованных реплик.");
  assert.equal(warnings.length,2);
  warnings.length=0;
  assert.equal(el("insert-translation").title,"translation.txt","Invalid imports keep the previous translation loaded");

  openDocument(makeDocument(102));
  setFirst(10);
  expectedNumbers = [10,11];
  const beforeSecondPage = requests.length;
  selectedFile = file("10. Следующая страница.\n11. Вторая реплика.");
  await press("import-translation","Загружено реплик · 2");
  assert.deepEqual(requests.slice(beforeSecondPage),["validate-translation"]);
  assert.equal(captures.length,2);
  assert.equal(groupNamed("AI · Номера"),undefined);
  assert.equal(groupNamed("AI · тайп"),undefined);
  assert.deepEqual(warnings,[]);
  await press("scan","Пронумеровано баблов · 2");
  await press("insert-translation","Вставлено реплик · 2");
  for (const layer of groupNamed("AI · тайп").layers) {
    assert.equal(layer.textItem.characterStyle.font,"Test-Bold");
    assert.equal(layer.textItem.characterStyle.size,15.5);
  }
  headerAction(customId,"edit");
  el("remove-template").click();
  el("remove-template").click();
  assert.equal(activeProject(),"base");
  assert.equal(JSON.parse(window.localStorage.getItem("ilin.lettering.templates.v1")).pinned,null);
  assert.equal(JSON.parse(window.localStorage.getItem("ilin.lettering.templates.v1")).templates.length,0);
  const projectsState = () => JSON.parse(window.localStorage.getItem("ilin.lettering.templates.v1"));
  const saveProject = label => {
    el("template-name").value=label;
    el("save-template").click();
    assert.ok(el("editor").hidden, el("editor-status").textContent);
    return activeProject();
  };
  el("add-project").click();
  assert.ok(el("remove-template").hidden);
  const parentId=saveProject("Лицуха");
  el("add-style").click();
  el("type-name").value="Звук";
  el("size").value="22";
  el("color").value="#112233";
  const sound=el("edit-type").value;
  saveProject("Лицуха");
  assert.equal(project(parentId).querySelector(".project-count").textContent,"(2)");
  assert.equal(styleRow(parentId,sound).querySelector(".style-size").textContent,"22 пт");
  assert.equal(styleRow(parentId,sound).querySelector(".style-dot"), null);
  assert.equal(styleRow(parentId,sound).querySelector(".style-number").textContent, "2");
  assert.equal(styleRow(parentId,sound).querySelectorAll(".style-grip circle").length,4);
  assert.equal(projectsState().templates.find(p=>p.id===parentId).types[1].color,"#112233");
  headerAction(parentId,"folder");
  const child=saveProject("Вторая глава");
  assert.ok(project(parentId).contains(project(child)));
  headerAction(parentId,"edit");
  assert.ok(!Array.from(el("parent-project").querySelectorAll("sp-menu-item")).some(item=>item.getAttribute("value")===child));
  el("cancel-edit").click();
  const beforeMove=projectsState();
  styleRow(parentId,sound).querySelector('[data-action="edit"]').click();
  assert.equal(el("type-name").value,"Звук");
  choose("destination",child);
  el("cancel-edit").click();
  assert.deepEqual(projectsState(),beforeMove);
  styleRow(parentId,sound).querySelector('[data-action="edit"]').click();
  choose("destination",child);
  saveProject("Лицуха");
  assert.equal(project(parentId).querySelector(".project-count").textContent,"(1)");
  assert.equal(project(child).querySelector(".project-count").textContent,"(2)");
  const moved = projectsState().templates.find(item=>item.id===child).types.at(-1);
  assert.equal(moved.label,"Звук");
  assert.equal(moved.size,22);
  assert.ok(styleRow(child,moved.id).hasAttribute("data-selected"));
  headerAction(parentId,"export");
  await until(()=>status().includes("Сохранено папок в JSON · 2") && !el("import-translation").disabled);
  const jsonExport = exportedProject;
  assert.equal(JSON.parse(jsonExport).folders[1].parent,0);
  const beforeFolderImport = projectsState();
  el("add-project").click();
  exportedProject='{"format":"ilin.ocr.projects.v1","folders":[{"parent":0}]}';
  el("load-project").click();
  await until(()=>!el("editor-status").hidden);
  assert.deepEqual(projectsState(),beforeFolderImport);
  exportedProject=jsonExport;
  el("load-project").click();
  await until(()=>!el("load-info").hidden);
  assert.equal(el("template-name").value,"Лицуха (2)");
  el("cancel-edit").click();
  assert.deepEqual(projectsState(),beforeFolderImport);
  el("add-project").click();
  el("load-project").click();
  await until(()=>!el("load-info").hidden);
  const importedRoot = saveProject("Лицуха (2)");
  const importedChild = projectsState().templates.find(t=>t.parent===importedRoot);
  assert.ok(project(importedRoot).contains(project(importedChild.id)));
  assert.equal(importedChild.label,"Вторая глава (2)");
  assert.equal(importedChild.types.at(-1).size,22);
  assert.notEqual(importedChild.types.at(-1).id,moved.id);
  for(const id of [importedChild.id,importedRoot]) {
    headerAction(id,"edit");
    el("remove-template").click();
    el("remove-template").click();
  }
  styleRow(child,moved.id).querySelector(".style-select").click();
  assert.deepEqual(projectsState(),beforeFolderImport);
  headerAction(parentId,"edit");
  el("remove-template").click();
  el("remove-template").click();
  assert.equal(project(parentId),null);
  assert.equal(project(child).parentNode,el("projects"));
  assert.equal(activeProject(),child);
  headerAction(child,"edit");
  el("remove-template").click();
  el("remove-template").click();
  assert.equal(projectsState().templates.length,0);
  assert.equal(el("recognized-scroll").hidden,false);
  console.log("PASS: project folders, nested groups, editing, assignment, transfer and safe deletion");
  for (const id of [104,105]) {
    openDocument({...makeDocument(id),height:2200});
    await press("scan","Пронумеровано баблов · 1");
    const data = JSON.parse(JSON.parse(doc.meta).numbering);
    assert.equal(data.guides.length,1);
    assert.equal(data.guides[0].original,"경계의 글자");
    assert.match(el("recognized").textContent,/^\d+\. 경계의 글자$/u);
    assert.equal(data.guides[0].ink.y,1820);
  }
  openDocument(makeDocument(106));
  setFirst(1);
  expectedNumbers = Array.from({length:12}, (_,index) => index + 1);
  await press("scan","Пронумеровано баблов · 12");
  const partial = expectedNumbers.filter(number => number !== 5);
  selectedFile = file([...partial].reverse().map(number => number + ". Фраза " + number).join("\n"));
  await press("import-translation","Загружено реплик · 11");
  await press("insert-translation","Вставлено реплик · 11");
  assertPhraseOrder(partial);

  const phrases = groupNamed("AI · тайп");
  const originalFirst = phrases.layers[0];
  originalFirst.name = "Моя первая реплика";
  selectedFile = file("5. Новая реплика");
  await press("import-translation","Загружено реплик · 1");
  await press("insert-translation","Вставлено реплик · 1");
  assertPhraseOrder(expectedNumbers);
  assert.equal(phrases.layers[0],originalFirst);
  const previousRows = [...el("recognized").querySelectorAll(".phrase")];
  const beforeMoves = moves;
  drag(11,0);
  await until(()=>status()==="Реплика №12 → №1" && !el("scan").disabled);
  assertPhraseOrder(expectedNumbers);
  assert.equal(moves-beforeMoves,1);
  drag(0,11);
  await until(()=>status()==="Реплика №1 → №12" && !el("scan").disabled);
  assertPhraseOrder(expectedNumbers);
  assert.equal(moves-beforeMoves,2);
  assert.equal(phrases.layers[0],originalFirst);
  assert.ok([...el("recognized").querySelectorAll(".phrase")].every((row,i)=>row===previousRows[i]));

  // A PSD from an older build may have reversed phrases and unrelated artwork between them.
  phrases.layers.reverse();
  const drawing = addLayer({name:"Правка",kind:"pixel"},phrases);
  await drawing.move(phrases.layers[5],"placeBefore");
  const drawingIndex = phrases.layers.indexOf(drawing);
  await press("insert-translation","Вставлено реплик · 1");
  assertPhraseOrder(expectedNumbers);
  assert.equal(phrases.layers[drawingIndex],drawing);
  assert.equal(phrases.layers.length,13);
  assert.equal(phrases.layers[0].name,"Моя первая реплика");
  setFirst(98);
  expectedNumbers = expectedNumbers.map(number => number + 97);
  selectedFile = file("100. Обновление");
  await press("import-translation","Загружено реплик · 1");
  await press("insert-translation","Вставлено реплик · 1");
  assertPhraseOrder(expectedNumbers);
  assert.match(phrases.layers[1].name,/^99 · /);
  assert.match(phrases.layers[2].name,/^100 · /);
  assert.match(phrases.layers.at(-1).name,/^109 · /);
  openDocument(makeDocument(107));
  setFirst(1);
  expectedNumbers = [1,2];
  await press("scan","Пронумеровано баблов · 2");
  selectedFile=file("1. Первая\n2. Вторая\n3. Третья");
  await press("import-translation","Загружено реплик · 3");
  await press("insert-translation","Вставлено реплик · 2");
  const oldSecond=groupNamed("AI · тайп").layers[1];
  const oldCenter=center(oldSecond);
  const meta=()=>JSON.parse(JSON.parse(doc.meta).numbering);
  const oldMarkers=meta().guides.map(g=>g.labelId);
  function list(){return [...el("recognized").querySelectorAll(".phrase")];}
  const count=captures.length;
  await press("precise-scan","Выделите одну реплику");
  assert.equal(captures.length,count);
  doc.selection={bounds:{left:98,top:82,right:188,bottom:133}};
  await press("precise-scan","Добавлена реплика №3");
  assert.equal(captures.length,count+1);
  assert.deepEqual({...captures.at(-1).options.sourceBounds},{left:98,top:82,width:90,height:51});
  assert.deepEqual(captures.at(-1).visible,["Фон","Оригинал"]);
  assert.deepEqual(meta().guides[2].ink,{x:101,y:86,width:84,height:43});
  assert.deepEqual(list().map(row=>row.textContent),["01. 그리고","02. 비가 온다","03. 사흘."]);
  await press("precise-scan","уже есть реплика №3");
  assert.equal(meta().guides.length,3);

  function drag(from,to,button=0,cancel=false) {
    const rows=list();
    const bounds={top:0,bottom:160};
    el("workspace").getBoundingClientRect=el("recognized-scroll").getBoundingClientRect=()=>bounds;
    rows.forEach((row,i)=>row.getBoundingClientRect=()=>({top:10+i*34,bottom:44+i*34}));
    const fire=(kind,index)=>rows[from].dispatchEvent(new window.MouseEvent(kind,{
      button,clientY:27+index*34,bubbles:true,cancelable:true,
    }));
    fire("pointerdown",from);
    fire("pointermove",to);
    fire(cancel?"pointercancel":"pointerup",to);
  }
  const beforeDrag=requests.length;
  drag(2,1,2);
  drag(2,1,0,true);
  assert.equal(meta().guides[2].original,"사흘.");
  drag(2,1);
  await until(()=>status()==="Реплика №3 → №2" && !el("scan").disabled);
  assert.equal(requests.length,beforeDrag);
  assert.deepEqual(list().map(row=>row.textContent),["01. 그리고","02. 사흘.","03. 비가 온다"]);
  assert.deepEqual([meta().guides[0].labelId,meta().guides[2].labelId],oldMarkers);
  assert.equal(meta().translationIds[3],oldSecond.id);
  assert.equal(meta().translationIds[2],undefined);
  assert.equal(oldSecond.name,"03 · Вторая");
  assert.deepEqual(center(oldSecond),oldCenter);
  for(const guide of meta().guides) {
    const label=groupNamed("AI · Номера").layers.find(l=>l.id===guide.labelId);
    assert.equal(label.textItem.contents,"0"+guide.number);
  }
  expectedNumbers=[1,2,3];
  await press("insert-translation","Вставлено реплик · 3");
  assertPhraseOrder(expectedNumbers);
  assert.equal(oldSecond.textItem.contents,"Третья");
  const added=groupNamed("AI · тайп").layers[1];
  assert.equal(added.textItem.contents,"Вторая");
  assert.deepEqual(center(added),[143,107.5]);
  assert.deepEqual(center(oldSecond),oldCenter);
  const page=doc;
  openDocument(makeDocument(108));
  openDocument(page);
  await until(()=>list()[1]?.textContent==="02. 사흘.");
  drag(1,2);
  await until(()=>status()==="Реплика №2 → №3" && !el("scan").disabled);
  assert.equal(groupNamed("AI · тайп").layers[2],added);
  assertPhraseOrder([1,2,3]);
  doc.selection.bounds={left:222,top:22,right:320,bottom:66};
  el("precise-scan").click();
  await until(()=>status().includes("Введите фразу вручную") && !el("add-manual").disabled);
  assert.equal(el("manual-entry").hidden,false);
  el("manual-text").value="수정";
  await press("add-manual","Добавлена реплика №4");
  assert.equal(meta().guides[3].original,"수정");
  assert.equal(el("manual-entry").hidden,true);
  assert.equal(meta().guides[3].box.x,222);
  assert.equal(groupNamed("AI · Номера").layers.length,4);
  setFirst(41);
  drag(3,1);
  await until(()=>status()==="Реплика №4 → №42" && !el("scan").disabled);
  assert.deepEqual(meta().guides.map(g=>g.number),[41,42,43,44]);
  assertPhraseOrder([41,43,44]);
  assert.equal(tempFolders,0,"Small snapshots should fit entirely in memory");
  openDocument(makeDocument(109));
  doc.selection={bounds:{left:30,top:20,right:155,bottom:66}};
  const beforeNative = captures.length;
  await press("precise-scan","Добавлена реплика №");
  assert.equal(captures.length,beforeNative,"Native selection text needs no rasterization");
  assert.equal(meta().guides[0].original,"그리고");
  openDocument({...makeDocument(110),height:3100,width:1200});
  await press("scan","Пронумеровано баблов · 1");
  assert.equal(tempFolders,1);
  assert.equal(deletedFolders,1);
  assert.ok(captures.every(capture=>capture.disposed));
  openDocument({...makeDocument(111),resolution:144,testSizes:{41:36,42:120}});
  setFirst(41);
  expectedNumbers=[41,42];
  await press("scan","Пронумеровано баблов · 2");
  selectedFile=file("42. Да\n41. А");
  await press("import-translation","Загружено реплик · 2");
  await press("insert-translation","Вставлено реплик · 2");
  assertPhraseOrder([41,42]);
  const pair = groupNamed("AI · тайп").layers;
  const points = () => pair.map(layer=>layer.textItem.characterStyle.size*72/doc.resolution);
  assert.deepEqual(points(),[18,20]);
  pair[1].textItem.characterStyle.size=2;
  await press("insert-translation","Вставлено реплик · 2");
  assert.deepEqual(points(),[18,16],"Reinsertion must correct even unchanged contents");
  pair[0].textItem.characterStyle.size=29;
  selectedFile=file("42. Только вторая");
  await press("import-translation","Загружено реплик · 1");
  await press("insert-translation","Вставлено реплик · 1");
  assert.deepEqual(points(),[14.5,16],"Preserve an in-range manual size");
  pair[1].textItem.characterStyle.size=60;
  await press("insert-translation","Вставлено реплик · 1");
  assert.deepEqual(points(),[14.5,16.5],"Use the earlier PSD layer for a partial file");
  openDocument({...makeDocument(112),resolution:144,testSizes:{41:80,42:120}});
  setFirst(41);
  await press("scan","Пронумеровано баблов · 2");
  selectedFile=file("41. А\n42. Здесь очень длинный текст, чтобы проверить нижнюю границу кегля");
  await press("import-translation","Загружено реплик · 2");
  await press("insert-translation","Вставлено реплик · 2");
  const [fitted,small] = groupNamed("AI · тайп").layers.map(layer=>layer.textItem.characterStyle.size);
  assert.ok(Math.abs(fitted-55*.96)<.001);
  assert.equal(reflows.at(-1),fitted);
  assert.equal(small,fitted-4,"Photoshop must not shrink a layer beyond two points");
  assert.match(status(),/границы текста в бабблах № 42/);
  openDocument({...makeDocument(113),useOriginal:true});
  setFirst(41);
  await press("scan","Пронумеровано баблов · 2");
  selectedFile=file("41. Очень длинная первая реплика.\n42. Следом.");
  await press("import-translation","Загружено реплик · 2");
  await press("insert-translation","Вставлено реплик · 2");
  const measuredLayers=groupNamed("AI · тайп").layers;
  const measured=()=>measuredLayers.map(layer=>Number(layer.textItem.characterStyle.size.toFixed(2)));
  assert.deepEqual(measured(),[19.6,21.6],"No extra shrinking by Photoshop after original sizing");
  await press("insert-translation","Вставлено реплик · 2");
  assert.deepEqual(measured(),[19.6,21.6],"Repeated inserts always start from the original");
  const oldRecord=meta();
  for (const item of Object.values(oldRecord.layerTypes)) delete item.autoSizePx;
  doc.meta=JSON.stringify({numbering:JSON.stringify(oldRecord)});
  measuredLayers[0].textItem.characterStyle.size=28;
  await press("insert-translation","Вставлено реплик · 2");
  assert.deepEqual(measured(),[19.6,21.6],"Update a matching legacy auto template once");
  measuredLayers[0].textItem.characterStyle.size=18;
  await press("insert-translation","Вставлено реплик · 2");
  assert.deepEqual(measured(),[18,20],"Keep a manual change and constrain further automatic sizes");
  const split = ["내가","이 자리에 오기까지","그것도"].map((original,i)=>{
    const box={x:100, y:[20,60,180][i], width:120, height:30};
    return {original,box,ink:box,firstWord:{fontSize:30}};
  });
  for (const manual of [true,false]) {
    openDocument({...makeDocument(manual?114:115),simulatedSpots:split});
    expectedNumbers=[4,5,6];
    setFirst(4);
    await press("scan","Пронумеровано баблов · 3");
    selectedFile=file("04. Сколько же мне пришлось.\n05. Ты же пришёл сюда!\n06. Следующая.");
    await press("import-translation","Загружено реплик · 3");
    await press("insert-translation","Вставлено реплик · 3");
    const group=groupNamed("AI · тайп");
    const [a,b,c]=group.layers;
    assert.ok(group.layers.every(l=>l.textItem.orientation==="horizontal"));
    b.textItem.orientation="vertical";
    const area={x:30,y:10,width:260,height:130};
    if (manual) {
      doc.selection={bounds:{left:30,top:10,right:290,bottom:140}};
      el("precise-scan").click();
      await until(()=>!el("add-manual").disabled && el("add-manual").textContent==="Объединить");
      assert.match(el("manual-text").value,/내가\n이 자리에/);
      el("cancel-manual").click();
      assert.equal(meta().guides.length,3);
      el("precise-scan").click();
      await until(()=>!el("add-manual").disabled && el("add-manual").textContent==="Объединить");
      el("add-manual").click();
      await until(()=>status().includes("Объединено в реплику №4") && !el("scan").disabled);
    } else {
      doc.simulatedSpots=[{...split[0],original:"내가\n이 자리에 오기까지",box:area},split[2]];
      await press("scan","Пронумеровано баблов · 2");
    }
    expectedNumbers=[4,5];
    assert.deepEqual(meta().guides.map(g=>g.number),expectedNumbers);
    await press("insert-translation","Вставлено реплик · 2");
    assert.equal(group.layers.filter(l=>l.visible).length,2);
    assert.equal(group.layers.filter(l=>!l.visible)[0],manual?b:c);
    assert.ok(group.layers.filter(l=>l.visible).every(l=>l.textItem.orientation==="horizontal"));
    assert.deepEqual(center(a),[160,75]);
    assert.deepEqual(center(group.layers.find(l=>l.id===meta().translationIds[5])),[160,195]);
    assert.equal(groupNamed("AI · Номера").layers.length,2);
    assert.equal(el("add-manual").textContent,"Добавить");
  }
  openDocument({...makeDocument(116),height:2700});
  setFirst(5);
  expectedNumbers=[5,6];
  await press("scan","Пронумеровано баблов · 2");
  assert.deepEqual(meta().guides.map(g=>g.original),["그 개고생도\n이제 안녕이다!","다음 문장"]);
  assert.equal(groupNamed("AI · Номера").layers.length,2);
  selectedFile=file("05. Первая.\n06. Следующая.");
  await press("import-translation","Загружено реплик · 2");
  await press("insert-translation","Вставлено реплик · 2");
  assertPhraseOrder([5,6]);
  assert.deepEqual(groupNamed("AI · тайп").layers.map(l=>l.textItem.contents),["Первая.","Следующая."]);
  headerAction("base","copy");
  el("add-type").click();
  el("add-type").click();
  el("add-type").click();
  assert.match(el("editor-status").textContent,/10 позиций/);
  const ten = saveProject("Десять");
  assert.deepEqual(Array.from(project(ten).querySelectorAll(".style-number"), n=>n.textContent),
    ["1","2","3","4","5","6","7","8","9","10"]);
  el("add-style").click();
  assert.ok(el("editor").hidden);
  assert.match(status(),/10 позиций/);
  console.log("PASS: automatic 1–10 numbering and capacity");
  console.log("PASS: horizontal type, manual merge/cancel, rescan and reposition, retire extra visible layers");
  console.log("PASS: 70% from original, repeat, previous PSD, manual change");
  console.log("PASS: two-point limit on new, refitted, partial and repeated Photoshop insertions");
  console.log("PASS: cached import, restore, retained marker IDs, single-move reorder, bounded tile storage and cleanup");
  console.log("PASS: selection-only OCR, manual fallback, drag, PSD re-open and insertion at the new numbers");
  console.log("PASS: staged numbered import, templates, ascending translation layers, partial inserts and renumbering");
})().catch(error=>{console.error(error,status(),warnings);process.exitCode=1;});
