const {chromium} = require('playwright-core');
const {readFileSync} = require('fs');
const root=process.env.ILIN_PANEL_DIR + '/';
(async()=>{
 const browser=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking'],env: {...process.env, XDG_CACHE_HOME:'/tmp/ilin-test-cache', XDG_CONFIG_HOME:'/tmp/ilin-test-config'}});
 try {
  const p=await browser.newPage({colorScheme:"dark",viewport:{width:275,height:490}});
  p.on("pageerror",e=>console.error(e));
  await p.route('http://localhost/**',async route=>{
    const url=new URL(route.request().url()).pathname.slice(1);
    if(url==='index.html')return route.fulfill({contentType:'text/html',body:readFileSync(root+url,'utf8')});
    if(url==='panel.css')return route.fulfill({contentType:'text/css',body:readFileSync(root+url,'utf8')});
    if(url==='panel.js')return route.fulfill({contentType:'text/javascript',body:'(function(require){'+readFileSync(root+url,'utf8')+'\n})(window.require)'});
    return route.abort();
  });
  await p.addInitScript(()=>{
    const guides=Array.from({length:32},(_,i)=>({labelId:i+50,number:i+1,original:["사흘.","어쩌면 나흘.","그리고 그 사실은\n앞으로도 변치 않을 것이다."][i]||("짧은 대사 "+(i+1)),box:{x:30,y:30+i*80,width:140,height:60}}));
    const labels={kind:"group",name:"AI · Номера",id:10,layers:guides.map(g=>({kind:"text",id:g.labelId,name:String(g.number),textItem:{contents:String(g.number)}}))};
    const doc={id:1,width:450,height:3500,layers:[labels],activeLayers:[]};
    let packet=JSON.stringify({numbering:JSON.stringify({width:450,height:3500,labelGroupId:10,guides})});
    const fonts=[{name:'A.C.M.E.',postScriptName:'ACMENormal',family:'A.C.M.E.'},{name:'Arial',postScriptName:'ArialMT',family:'Arial'}];
    const app={documents:[doc],activeDocument:doc,fonts,SolidColor:class {rgb={}}};
    const ps={app,constants:{LayerKind:{TEXT:"text",GROUP:"group"}},action:{addNotificationListener(){},async batchPlay([c]){if(c._obj==='get')return [{XMPMetadataAsUTF8:packet}]; packet=c.to.XMPMetadataAsUTF8;return [{}]}},core:{executeAsModal:async fn=>fn({reportProgress(){},hostControl:{suspendHistory(){},resumeHistory(){}}})}};
    const uxp={entrypoints:{setup(){}},storage:{formats:{}},xmp:{XMPMeta:class {static registerNamespace(){} constructor(s){this.data=JSON.parse(s)}getProperty(_,n){return {value:this.data[n]}} setProperty(_,n,v){this.data[n]=v}serialize(){return JSON.stringify(this.data)}}}};
    window.require=name=>({uxp,photoshop:ps,os:{platform:()=>"win32"}})[name];
    for(const tag of ['sp-picker','sp-textfield'])customElements.define(tag,class extends HTMLElement {
      get value(){return this.getAttribute("value")||''}
      set value(v){this.setAttribute("value",v)}
    });
  });
  await p.goto("http://localhost/index.html");
  await p.addStyleTag({content:`
  .panel,.editor-fields {scrollbar-gutter:stable} body{font: 12px/1.4 Arial, sans-serif;background:#535353;color:#eee}
  sp-picker,sp-textfield{background:#272727;height:30px;border-radius:4px;box-sizing:border-box;padding:7px 9px;overflow:hidden;white-space:nowrap}
  sp-picker:after{content:'⌄';float:right}
  sp-picker sp-menu-item:not([selected]){display:none}
  sp-textfield:before{content:attr(value)}
  sp-textfield[value=""]:before{content:attr(placeholder);color:#aaa}
  sp-label{color:#ccc;font:11px/22px Arial}
  sp-button{display:flex;box-sizing:border-box;justify-content:center;align-items:center;border-radius:16px;height:32px;padding:0 11px;font-weight:600;white-space:nowrap;color:#fff;background:#156bd1}
  sp-button[size=s]{height:27px;font-size:11px}
  sp-button[variant=primary]{color:#222;background:#e6e6e6}
  sp-button[variant=secondary]{color:#ddd;background:transparent;border:1.5px solid #bbb}
  sp-checkbox{line-height:28px}
  .check-icon{display:block;border:1px solid #ddd;width:12px;height:12px;border-radius:2px;margin-right:7px}
  sp-detail{font-size:11px}
  `});

  const assert=require("node:assert/strict");

  const tip=p.locator("#icon-tooltip");
  const bar='[data-project="dog"] .project-header';
  const action=key=>p.locator(bar+' [data-action="'+key+'"]');
  const row='[data-project="dog"] [data-style="dialogue"]';
  const styleAction=key=>p.locator(row+' [data-action="'+key+'"]');
  async function check(el, text) {
    await el.scrollIntoViewIfNeeded();
    await p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    await el.hover();
    await p.waitForFunction(label => {
      const tip=document.getElementById("icon-tooltip");
      return !tip.hidden && tip.textContent===label;
    }, text, {timeout:2500});
    const t=await tip.boundingBox(), b=await el.boundingBox();
    assert.ok(t.x >= 4 && t.x+t.width <= p.viewportSize().width-4);
    assert.ok(t.y >= 4 && t.y+t.height <= p.viewportSize().height-4);
    assert.ok(t.y + t.height < b.y || t.y > b.y + b.height);
    assert.equal(await el.getAttribute('aria-describedby'),'icon-tooltip');
  }
  await require("./shortcut-controls.cjs")(p, check, root);
  await p.setViewportSize({width:320,height:680});
  await p.click('[data-project=base] .project-toggle');
  await check(action("copy"),"Копировать стили в новую папку");
  await check(action("edit"),"Изменить проект и его стили");
  await check(action("export"),"Сохранить папку со стилями в JSON");
  await check(action("folder"),"Добавить подпапку");
  await p.keyboard.press("Escape");
  assert.ok(await tip.isHidden());
  const toggle=p.locator(bar+' .project-chevron');
  await check(toggle,"Раскрыть папку");
  await toggle.click();
  assert.ok(await tip.isHidden());
  await check(toggle,"Свернуть папку");
  await require("./verify-style-order.cjs")(p, check, root);
  await check(styleAction("edit"),"Изменить стиль реплики");
  await check(styleAction("apply"),"Применить параметры шрифта, сохранив цвет и эффекты");
  await p.mouse.move(4,5);
  assert.ok(await tip.isHidden());
  await action("edit").hover();
  await p.mouse.move(3,3);
  await p.waitForTimeout(360);
  assert.ok(await tip.isHidden(),"brief hover does not leave delayed tips");
  for (const [width,height] of [[220,180],[248,350],[360,650]]) {
    await p.setViewportSize({width,height});
    await check(action("export"),"Сохранить папку со стилями в JSON");
    if (process.env.ILIN_SCREENSHOTS) await p.screenshot({path:root+'tooltip-'+width+'.png'});
    await p.mouse.wheel(0,120);
    await tip.waitFor({state:"hidden",timeout:1500});
    await check(styleAction("apply"),"Применить параметры шрифта, сохранив цвет и эффекты");
  }
  await styleAction("edit").click();
  assert.ok(await tip.isHidden());
  assert.ok(await p.locator('#editor').isVisible());
  await p.click('#cancel-edit');
  await check(action("copy"),"Копировать стили в новую папку");
  await action("copy").click();
  assert.ok(await tip.isHidden());
  assert.ok(await p.locator('#editor').isVisible());
  console.log("PASS: folder and style hover, rapid movement, dismiss, click-through and panel bounds.");
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
