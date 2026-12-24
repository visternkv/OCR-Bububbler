const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");

(async () => {
  const plugin = join(__dirname, "../photoshop-plugin");
  const base = process.env.ILIN_PANEL_DIR || join(plugin, "src");
  const manifest = JSON.parse(await readFile(join(process.env.ILIN_PANEL_DIR || plugin, "manifest.json"), "utf8"));
  const panel = manifest.entrypoints.find(item => item.id === "ilin-ocr");
  assert.ok(panel.minimumSize.width <= 220 && panel.minimumSize.height <= 180);
  assert.ok(panel.maximumSize?.width >= 1920 && panel.maximumSize?.height >= 1080);
  const html = await readFile(join(base, "index.html"), "utf8");
  const css = await readFile(join(base, "panel.css"), "utf8");
  const phrases = Array.from({length:60}, (_, index) => (index+1)+". Тестовая реплика").join("\n");
  const browser = await chromium.launch({
    executablePath: "/usr/bin/chromium",
    args: ["--no-sandbox","--disable-dev-shm-usage","--disable-background-networking"],
    env: {...process.env,XDG_CACHE_HOME:"/tmp/ilin-test-cache",XDG_CONFIG_HOME:"/tmp/ilin-test-config"},
  });
  try {
    const page = await browser.newPage({viewport:panel.minimumSize});
    await page.route("http://127.0.0.1:3082/**", async route => {
      const asset = new URL(route.request().url()).pathname;
      if (asset === "/panel.css") {
        await route.fulfill({contentType:"text/css",body:css});
      } else if (asset === "/panel.js") {
        await route.fulfill({contentType:"text/javascript",body:
          "document.getElementById('recognized').textContent="+JSON.stringify(phrases)+";" +
          "document.getElementById('projects').innerHTML='<div style=\"height:1800px\">Проекты</div>';"});
      } else {
        await route.fulfill({contentType:"text/html",body:html});
      }
    });
    await page.goto("http://127.0.0.1:3082/");
    // Give the simulated Spectrum controls the space they occupy in Photoshop.
    await page.addStyleTag({content:`
      body { font: 12px/1.4 Arial, sans-serif }
      sp-button { height:32px; display:flex; white-space:nowrap }
      sp-button[size=s] { height:24px; font-size:11px }
      sp-picker,sp-textfield { height:32px; overflow:hidden }
      sp-menu-item:not([selected]) { display:none }
      sp-label { font:11px/22px Arial }
    `});
    const region = page.locator("#recognized-scroll");
    const projects = page.locator("#projects");
    let mediumHeight;
    for (const viewport of [panel.minimumSize,{width:248,height:350},{width:333,height:350},
        panel.preferredFloatingSize,{width:320,height:745},{width:640,height:745},panel.minimumSize]) {
      await page.setViewportSize(viewport);
      const layout = await page.locator("#workspace").evaluate(element => ({
        width:element.offsetWidth, height:element.offsetHeight,
        overflow:element.scrollWidth-element.clientWidth,
        button:document.getElementById("scan").offsetWidth,
        preview:document.getElementById("recognized-scroll").offsetWidth,
        projectHeight:document.getElementById("projects").clientHeight,
        stacked:document.getElementById("recognized-scroll").getBoundingClientRect().bottom <
          document.getElementById("projects").getBoundingClientRect().top,
      }));
      assert.equal(layout.width, viewport.width);
      assert.ok(Math.abs(layout.height-viewport.height) <= 1);
      assert.equal(layout.overflow,0);
      assert.ok(layout.stacked && layout.projectHeight >= 100);
      assert.ok(layout.button >= viewport.width-40 && layout.button === layout.preview);
      await region.scrollIntoViewIfNeeded();
      await region.evaluate(element => element.scrollTop = 0);
      const initial = await region.evaluate(element => ({visible:element.clientHeight,total:element.scrollHeight,offset:element.scrollTop}));
      // Both lists share the space added when the panel gets taller.
      if (viewport === panel.preferredFloatingSize) mediumHeight = [initial.visible,layout.projectHeight];
      if (viewport.height === 745) {
        const phrasesGrow = initial.visible - mediumHeight[0];
        const projectsGrow = layout.projectHeight - mediumHeight[1];
        assert.ok(phrasesGrow > 60 && projectsGrow > 60);
        assert.ok(Math.abs(phrasesGrow-projectsGrow) < 2);
      }
      assert.ok(initial.visible >= 70);
      assert.ok(initial.total > initial.visible);
      assert.equal(initial.offset,0);
      await region.hover();
      await page.mouse.wheel(0, 4000);
      await page.waitForFunction(() => {
        const element = document.getElementById("recognized-scroll");
        return element.scrollTop > 0 && Math.abs(element.scrollHeight-element.clientHeight-element.scrollTop) < 2;
      });
      const trailingText = await page.locator("#recognized").textContent();
      assert.ok(trailingText.endsWith("60. Тестовая реплика"));
      const lastPhrase = await region.evaluate(element => element.scrollTop);
      await projects.scrollIntoViewIfNeeded();
      await projects.evaluate(element => element.scrollTop = 0);
      await projects.hover();
      await page.mouse.wheel(0, 4000);
      await page.waitForFunction(() => {
        const element = document.getElementById("projects");
        return element.scrollTop > 0 && Math.abs(element.scrollHeight-element.clientHeight-element.scrollTop) < 2;
      });
      assert.equal(await region.evaluate(element => element.scrollTop), lastPhrase);
    }
    console.log("Passed simultaneous layout, live resizing and independent wheel scrolling of both lists.");
  } finally {
    await browser.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
