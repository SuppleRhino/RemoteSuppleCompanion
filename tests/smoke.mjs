import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "web");
const types = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".webp": "image/webp",
  ".woff2": "font/woff2"
};

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const relative = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname).replace(/^\/+/, "");
      const file = path.resolve(root, relative);
      if (!file.startsWith(root + path.sep) && file !== root) {
        res.writeHead(403).end();
        return;
      }
      const info = await stat(file);
      if (!info.isFile()) {
        res.writeHead(404).end();
        return;
      }
      const body = await readFile(file);
      res.writeHead(200, { "Content-Type": types[path.extname(file).toLowerCase()] || "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function main() {
  const { server, base } = await startServer();
  const launchOptions = {};
  if (process.env.SMOKE_CHANNEL) launchOptions.channel = process.env.SMOKE_CHANNEL;
  const browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });

  const now = new Date().toISOString();
  const character = {
    id: "chr_smoke",
    name: "Smoke Test",
    faction: "alliance",
    race: "human",
    cls: "warrior",
    role: "Tank",
    professions: ["mining", "blacksmithing"],
    status: "created",
    level: 20,
    gender: "male",
    talents: {},
    talentPlan: [],
    profSkill: {},
    checklist: [],
    notes: "",
    crafting: {
      items: [{
        id: "cf_keep",
        name: "Existing Item",
        qty: 1,
        done: false,
        consumed: null,
        materials: [{ name: "Copper Bar", qty: 2 }]
      }],
      owned: {}
    },
    armory: { region: "us", realm: "Normal", origin: "sync" },
    currency: null,
    updatedAt: now
  };
  const wrapper = {
    exists: true,
    revision: 1,
    updatedAt: now,
    pending: false,
    remote: false,
    document: { schema: 1, characters: [character], tombstones: [] }
  };
  await context.addInitScript(({ wrapper, legacy }) => {
    try {
      localStorage.setItem("wowforever.store.v1", JSON.stringify(wrapper));
      localStorage.setItem("wowforever.characters.v1", JSON.stringify(legacy));
    } catch {}
  }, { wrapper, legacy: [character] });

  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", err => errors.push(`pageerror: ${err.message}`));
  page.on("console", msg => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()} @ ${msg.location().url || "unknown"}`);
  });

  const check = (name, fn) => {
    try {
      fn();
      console.log(`ok - ${name}`);
    } catch (err) {
      console.error(`not ok - ${name}`);
      throw err;
    }
  };

  try {
    // Boot and render the tracked character tile from the seeded store.
    await page.goto(`${base}/index.html`);
    await page.waitForSelector("a.char-tile");
    check("home tile renders", () => {
      assert.match(page.url(), /\/index\.html$/);
    });
    const tileText = await page.locator("a.char-tile").first().innerText();
    assert.match(tileText, /Smoke Test/);
    const pill = page.locator("#sync-pill");
    assert.equal(await pill.count(), 1);
    assert.equal(await pill.isHidden(), true);
    assert.equal(await page.locator('.topnav-link[href="settings.html"]').count(), 1);
    assert.equal(await page.locator("#home-refresh").isVisible(), true);
    console.log("ok - home boots with tracked tile, header action, settings link and hidden local sync pill");

    // Tracked Characters focus page shows the same tile and drills into the character.
    await page.goto(`${base}/tracked.html`);
    await page.waitForSelector("#tracked a.char-tile");
    assert.equal((await page.locator("h1").innerText()).trim(), "Tracked Characters");
    assert.match(await page.locator("#tracked a.char-tile").first().innerText(), /Smoke Test/);
    await page.locator("#tracked a.char-tile").first().click();
    await page.waitForURL(/\/character\.html\?id=chr_smoke$/);
    await page.waitForSelector("#plan-head h1");
    console.log("ok - Tracked Characters lists tiles and drills into the character plan");

    // Character plan: level +1.
    assert.equal((await page.locator("#plan-head h1").innerText()).trim(), "Smoke Test");
    assert.equal(await page.locator("#plan-level").inputValue(), "20");
    await page.locator("#plan-level-up").click();
    await page.waitForFunction(() => document.querySelector("#plan-level")?.value === "21");
    await page.waitForFunction(() => {
      const raw = localStorage.getItem("wowforever.store.v1");
      return raw && JSON.parse(raw).document.characters[0].level === 21;
    });
    console.log("ok - level +1 updates the character and saved store");

    // Crafting: add item, name it and confirm it is saved at the top.
    assert.equal(await page.locator(".craft-item").count(), 1);
    await page.locator("#craft-add-item").click();
    await page.waitForFunction(() => document.querySelectorAll(".craft-item").length === 2);
    const activeIsName = await page.evaluate(() =>
      document.activeElement?.matches('.craft-item [data-field="name"]') || false
    );
    assert.equal(activeIsName, true);
    const newName = page.locator(".craft-item").first().locator('[data-field="name"]');
    await newName.fill("Copper Bracers");
    await page.waitForFunction(() => {
      const raw = localStorage.getItem("wowforever.store.v1");
      return raw && JSON.parse(raw).document.characters[0].crafting.items[0].name === "Copper Bracers";
    });
    console.log("ok - craft add item saves a new top item");

    // Game Setup panel opens, shows its controls and closes again.
    const setupToggle = page.locator("#game-setup-toggle");
    assert.equal(await setupToggle.isVisible(), true);
    assert.equal(await page.locator("#game-setup").isHidden(), true);
    await setupToggle.click();
    await page.locator("#game-setup").waitFor({ state: "visible" });
    assert.equal(await setupToggle.getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator("#game-choose-folder").isVisible(), true);
    assert.equal(await page.locator("#game-install-addon").isVisible(), true);
    await setupToggle.click();
    await page.locator("#game-setup").waitFor({ state: "hidden" });
    assert.equal(await setupToggle.getAttribute("aria-expanded"), "false");
    console.log("ok - Game Setup opens and closes with folder and addon controls");

    // Settings page holds character import and (on Remote) the host connection form.
    await page.goto(`${base}/settings.html`);
    await page.waitForSelector("#imp-region");
    assert.equal(await page.locator("#imp-region option").count(), 2);
    assert.equal(await page.locator("#imp-realm option").count(), 4);
    assert.equal(await page.locator("#imp-btn").isVisible(), true);
    assert.equal((await page.locator('.topnav-link[aria-current="page"]').textContent()).trim(), "Settings");
    console.log("ok - Settings page holds character import" + (await page.locator("#remote-url").count() ? " and host connection" : ""));

    // Classic is the default and keeps its warcraftcn styling + fonts.
    await page.goto(`${base}/index.html`);
    await page.waitForSelector("a.char-tile");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme || ""), "");
    assert.equal(await page.locator(".mode-pick").isHidden(), true);
    const classicLook = await page.evaluate(() => ({
      bodyFont: getComputedStyle(document.body).fontFamily,
      tileBorder: getComputedStyle(document.querySelector("a.char-tile.wc-panel")).borderImageSource
    }));
    assert.match(classicLook.bodyFont, /Marcellus/);
    assert.match(classicLook.tileBorder, /human-panel/);
    console.log("ok - Classic is the default and keeps its fonts and warcraftcn frame");

    // Modern theme: switchable Light/Dark modes, self-hosted fonts, persisted across pages.
    await page.locator('.theme-switch [data-set-theme="modern"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "modern" && document.documentElement.dataset.mode === "light");
    assert.equal(await page.locator(".mode-pick").isVisible(), true);
    const modernFontsLoaded = await page.evaluate(() => Promise
      .all([document.fonts.load('16px "Newsreader"'), document.fonts.load('16px "Familjen Grotesk"'), document.fonts.load('12px "DM Mono"')])
      .then(lists => lists.every(list => list.length > 0)));
    assert.equal(modernFontsLoaded, true);
    const modernLight = await page.evaluate(() => ({
      bg: getComputedStyle(document.body).backgroundColor,
      h1: getComputedStyle(document.querySelector("h1")).fontFamily,
      tileBorder: getComputedStyle(document.querySelector("a.char-tile.wc-panel")).borderImageSource
    }));
    assert.equal(modernLight.bg, "rgb(244, 236, 224)");
    assert.match(modernLight.h1, /Newsreader/);
    assert.equal(modernLight.tileBorder, "none");
    await page.locator('.mode-pick [data-set-mode="dark"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.mode === "dark");
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(22, 14, 23)");
    await page.goto(`${base}/tracked.html`);
    await page.waitForSelector("#tracked a.char-tile");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "modern");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.mode), "dark");
    await page.locator('.theme-switch [data-set-theme="classic"]').click();
    await page.waitForFunction(() => !document.documentElement.dataset.theme);
    assert.equal(await page.locator(".mode-pick").isHidden(), true);
    assert.match(await page.evaluate(() => getComputedStyle(document.body).fontFamily), /Marcellus/);
    await page.evaluate(() => { localStorage.removeItem("supple.theme"); localStorage.removeItem("supple.mode"); });
    console.log("ok - Modern switches Light/Dark, loads self-hosted fonts, persists, and returns to Classic");

    // Mobile navigation touch targets and page fit.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/races.html`);
    await page.waitForSelector(".topnav-inner");
    const mobile = await page.evaluate(() => {
      const links = [...document.querySelectorAll(".topnav-inner a")]
        .filter(a => !a.hidden)
        .map(a => {
          const rect = a.getBoundingClientRect();
          return { text: a.textContent.trim(), width: rect.width, height: rect.height };
        });
      return {
        links,
        pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1
      };
    });
    assert.ok(mobile.links.length >= 6);
    assert.equal(mobile.links.every(link => link.height >= 44), true, JSON.stringify(mobile.links));
    assert.equal(mobile.links.every(link => link.width >= 44), true, JSON.stringify(mobile.links));
    assert.equal(mobile.pageFits, true);
    const mobileSwitch = await page.evaluate(() => [...document.querySelectorAll(".theme-switch button")]
      .filter(btn => btn.offsetParent !== null)
      .map(btn => {
        const rect = btn.getBoundingClientRect();
        return { text: btn.textContent.trim(), width: rect.width, height: rect.height };
      }));
    assert.equal(mobileSwitch.every(btn => btn.height >= 44 && btn.width >= 44), true, JSON.stringify(mobileSwitch));

    // Modern on a phone: Home + Races fit, theme switch works from the scrolling top bar.
    await page.locator('.theme-switch [data-set-theme="modern"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "modern");
    await page.waitForTimeout(300);
    const modernMobile = await page.evaluate(() => ({
      pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
      bg: getComputedStyle(document.body).backgroundColor,
      modeButtons: [...document.querySelectorAll(".mode-pick button")].map(btn => {
        const rect = btn.getBoundingClientRect();
        return { height: rect.height, width: rect.width };
      })
    }));
    assert.equal(modernMobile.pageFits, true);
    assert.equal(modernMobile.bg, "rgb(244, 236, 224)");
    assert.equal(modernMobile.modeButtons.every(btn => btn.height >= 44 && btn.width >= 44), true, JSON.stringify(modernMobile.modeButtons));
    await page.goto(`${base}/index.html`);
    await page.waitForSelector("a.char-tile");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "modern");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), true);
    await page.goto(`${base}/character.html?id=chr_smoke`);
    await page.waitForSelector("#plan-head h1");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), true);
    assert.equal(await page.locator("#plan-head h1").isVisible(), true);
    await page.evaluate(() => { localStorage.removeItem("supple.theme"); localStorage.removeItem("supple.mode"); });
    console.log("ok - Modern mobile pages fit and mode switches meet 44px touch targets");

    check("no browser errors", () => assert.deepEqual(errors, []));
    console.log("smoke tests passed");
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
