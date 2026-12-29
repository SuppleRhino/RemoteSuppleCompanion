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
    assert.equal(await page.locator(".page-home .faction-group").count(), 1);
    assert.equal((await page.locator(".page-home .group-head h3").innerText()).trim(), "Alliance");
    assert.equal(await page.locator(".page-home .roster-bar .rule-note").count(), 0);
    assert.equal(await page.locator("#home-pull-msg").isVisible(), false);
    assert.equal(await page.locator('.page-home .roster-actions a[href="tracked.html"]').isVisible(), true);
    console.log("ok - home boots with tracked tile, header action, settings link and hidden local sync pill");

    // Tracked Characters focus page shows the same tile and drills into the character.
    await page.goto(`${base}/tracked.html`);
    await page.waitForSelector("#tracked a.char-tile");
    assert.equal((await page.locator("h1").innerText()).trim(), "Tracked Characters");
    assert.equal(await page.locator(".page-tracked .roster-bar .rule-note").count(), 0);
    assert.equal(await page.locator('.page-tracked .roster-actions a[href="settings.html"]').isVisible(), true);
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

    // Settings page holds add-on install and sync info with the shared Game Setup controls.
    assert.equal(await page.locator("#addon-h").isVisible(), true);
    assert.equal(await page.locator("#settings-game-setup").isVisible(), true);
    assert.equal(await page.locator("#settings-game-path").isVisible(), true);
    assert.equal(await page.locator("#settings-game-choose-folder").isVisible(), true);
    assert.equal(await page.locator("#settings-game-install-addon").isVisible(), true);
    const addonSteps = await page.locator(".settings-addon-steps").innerText();
    assert.match(addonSteps, /Save & Reload/);
    assert.match(addonSteps, /Pull All from Game/);
    assert.match(addonSteps, /Supple Companion Bridge/);
    console.log("ok - Settings page holds add-on install and sync info");

    // Hide server and remote functions toggle hides Host Connection + Sync controls and persists across pages.
    await page.locator("#toggle-remote-ui").click();
    assert.equal(await page.locator("html").getAttribute("data-hide-remote"), "true");
    assert.equal(await page.locator('[aria-labelledby="remote-h"]').isVisible(), false);
    assert.equal(await page.locator("#toggle-remote-ui").getAttribute("aria-pressed"), "true");
    await page.goto(`${base}/index.html`);
    assert.equal(await page.locator("html").getAttribute("data-hide-remote"), "true");
    assert.equal(await page.locator("#home-refresh").isVisible(), false);
    await page.goto(`${base}/settings.html`);
    assert.equal(await page.locator('[aria-labelledby="remote-h"]').isVisible(), false);
    await page.locator("#toggle-remote-ui").click();
    assert.equal(await page.locator("html").getAttribute("data-hide-remote"), null);
    assert.equal(await page.locator('[aria-labelledby="remote-h"]').isVisible(), true);
    assert.equal(await page.locator("#toggle-remote-ui").getAttribute("aria-pressed"), "false");
    console.log("ok - Hide server and remote features toggle hides Host Connection and Sync Now and persists");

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

    // Pull from Game against a mocked Forever traits snapshot works for every class,
    // mapping flat trait talent names into that class's own trees plus profession skills.
    const talentContext = await browser.newContext({ viewport: { width: 1200, height: 860 } });
    await talentContext.addInitScript(() => {
      window.__TEST_ROLE__ = null;
      window.__TAURI__ = { core: { invoke: async (cmd, args) => {
        if (cmd === "load_store") {
          const raw = localStorage.getItem("wowforever.store.v1");
          const w = raw ? JSON.parse(raw) : { document: { schema: 1, characters: [], tombstones: [] } };
          return JSON.stringify({ exists: true, revision: w.revision || 1, updatedAt: w.updatedAt || new Date().toISOString(), pending: false, remote: false, sync: { configured: false, ok: false, conflicts: [] }, document: w.document });
        }
        if (cmd === "save_store") {
          const doc = JSON.parse(args.document);
          const raw = localStorage.getItem("wowforever.store.v1");
          const w = raw ? JSON.parse(raw) : {};
          const next = { ...w, exists: true, revision: (Number(w.revision) || 1) + 1, updatedAt: new Date().toISOString(), pending: false, remote: false, sync: { configured: false, ok: false, conflicts: [] }, document: doc };
          localStorage.setItem("wowforever.store.v1", JSON.stringify(next));
          return JSON.stringify(next);
        }
        if (cmd === "game_setup_info") {
          return JSON.stringify({ path: "C:\\Test\\WoW", effectivePath: "C:\\Test\\WoW\\_forever_", detected: false, addonInstalled: true, savedVariablesFound: true });
        }
        if (cmd === "pull_game_snapshot") {
          const role = window.__TEST_ROLE__;
          if (!role) throw new Error("No test role set");
          const talentNodes = [];
          TALENT_DATA.classes[role.cls].trees.forEach((tree, ti) => {
            tree.talents.slice(0, 2).forEach((tal, i) => {
              talentNodes.push({ name: tal.name, rank: Math.min(tal.max, ti === 0 ? 2 : 1), maxRank: tal.max, spellId: 90000 + ti * 10 + i, nodeId: 100 + ti * 10 + i });
            });
          });
          return JSON.stringify({
            file: "C:\\Test\\WoW\\_forever_\\WTF\\Account\\TEST\\SavedVariables\\SuppleCompanionBridge.lua",
            snapshot: { name: role.name, realm: "Normal", level: 20, money: 123456, savedAt: 1798520000, items: [{ id: 2840, name: "Copper Bar", count: 7 }], skills: role.skills, talentNodes }
          });
        }
        return null;
      } } };
    });
    const talentPage = await talentContext.newPage();
    const talentErrors = [];
    talentPage.on("pageerror", err => talentErrors.push(err.message));
    const classCases = [
      ["warrior", "human", "alliance"], ["paladin", "human", "alliance"], ["hunter", "dwarf", "alliance"],
      ["rogue", "human", "alliance"], ["priest", "human", "alliance"], ["shaman", "orc", "horde"],
      ["mage", "human", "alliance"], ["warlock", "human", "alliance"], ["druid", "night-elf", "alliance"]
    ];
    for (const [cls, race, faction] of classCases) {
      const id = `chr_${cls}`;
      const chr = {
        id, name: `${cls[0].toUpperCase()}${cls.slice(1)} Tester`, faction, race, cls, role: "dps",
        professions: ["mining", "blacksmithing"], status: "created", level: 20, gender: "male",
        talents: {}, talentPlan: [], profSkill: {}, checklist: [], notes: "",
        crafting: { items: [{ id: "cf1", name: "Copper Bracers", qty: 1, done: false, consumed: null, materials: [{ name: "Copper Bar", qty: 2 }] }], owned: {} },
        updatedAt: new Date().toISOString()
      };
      const wrapper = { exists: true, revision: 1, updatedAt: new Date().toISOString(), pending: false, remote: false, document: { schema: 1, characters: [chr], tombstones: [] } };
      await talentPage.goto(`${base}/index.html`, { waitUntil: "domcontentloaded" });
      await talentPage.evaluate(w => localStorage.setItem("wowforever.store.v1", JSON.stringify(w)), wrapper);
      await talentPage.goto(`${base}/character.html?id=${id}`, { waitUntil: "networkidle" });
      await talentPage.waitForFunction(() => document.querySelector("#plan-head h1")?.textContent.trim().endsWith("Tester"));
      const expected = await talentPage.evaluate(classId => {
        const trees = TALENT_DATA.classes[classId].trees.map((tree, ti) => ({
          tree: tree.name,
          talents: tree.talents.slice(0, 2).map(tal => [tal.name, Math.min(tal.max, ti === 0 ? 2 : 1)])
        }));
        window.__TEST_ROLE__ = {
          cls: classId,
          name: document.querySelector("#plan-head h1").textContent.trim(),
          skills: [{ name: "Mining", rank: 75, maxRank: 150 }, { name: "Blacksmithing", rank: 42, maxRank: 75 }, { name: "Cooking", rank: 30, maxRank: 75 }, { name: "Defense", rank: 150, maxRank: 300 }]
        };
        return trees;
      }, cls);
      await talentPage.locator("#game-pull").click();
      await talentPage.waitForFunction(charId => {
        const w = JSON.parse(localStorage.getItem("wowforever.store.v1") || "{}");
        const c = w.document?.characters?.find(x => x.id === charId);
        return Boolean(c && c.game && c.game.pulledAt);
      }, id, { timeout: 15000 });
      const pulled = await talentPage.evaluate(charId => {
        const w = JSON.parse(localStorage.getItem("wowforever.store.v1") || "{}");
        const c = w.document.characters.find(x => x.id === charId);
        return { talents: c.talents, profSkill: c.profSkill, currency: c.currency, message: document.querySelector("#armory-msg")?.textContent || "", nodes: c.game.talentNodes?.length || 0 };
      }, id);
      const expectedTalents = {};
      for (const tree of expected) {
        expectedTalents[tree.tree] = Object.fromEntries(tree.talents);
      }
      assert.deepEqual(pulled.talents, expectedTalents, `${cls} trees`);
      assert.deepEqual(pulled.profSkill, { mining: 75, blacksmithing: 42, cooking: 30 }, `${cls} professions`);
      assert.deepEqual(pulled.currency, { gold: 12, silver: 34, copper: 56 }, `${cls} currency`);
      assert.equal(pulled.nodes, 6, `${cls} trait nodes`);
      assert.match(pulled.message, /3 profession levels, 6 talents/);
      assert.doesNotMatch(pulled.message, /none matched|not recognised/);
    }
    assert.deepEqual(talentErrors, []);
    await talentContext.close();
    console.log("ok - Pull from Game maps traits and professions for all 9 classes");

    // Home "Pull All from Game": pulls every tracked character from the addon snapshots
    // in one action, updates gold for Alliance and Horde correctly, and keeps existing
    // currency when a snapshot has no money value.
    const pullAllContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await pullAllContext.addInitScript(() => {
      window.__TAURI__ = { core: { invoke: async (cmd, args) => {
        const readWrapper = () => {
          const raw = localStorage.getItem("wowforever.store.v1");
          return raw ? JSON.parse(raw) : { document: { schema: 1, characters: [], tombstones: [] } };
        };
        if (cmd === "load_store") {
          const w = readWrapper();
          return JSON.stringify({ exists: true, revision: w.revision || 1, updatedAt: new Date().toISOString(), pending: !!w.pending, remote: false, sync: { configured: false, ok: false, conflicts: [] }, document: w.document });
        }
        if (cmd === "save_store") {
          const w = readWrapper();
          const doc = JSON.parse(args.document);
          const next = { ...w, exists: true, revision: (Number(w.revision) || 1) + 1, updatedAt: new Date().toISOString(), pending: true, remote: false, sync: { configured: false, ok: false, conflicts: [] }, document: doc };
          localStorage.setItem("wowforever.store.v1", JSON.stringify(next));
          return JSON.stringify(next);
        }
        if (cmd === "sync_store") {
          const w = readWrapper();
          return JSON.stringify({ exists: true, revision: w.revision || 1, updatedAt: w.updatedAt || new Date().toISOString(), pending: false, remote: true, sync: { configured: true, ok: true, message: "Synced with host.", conflicts: [] }, document: w.document });
        }
        if (cmd === "pull_game_snapshot") {
          if (args.name === "Alliance Hero") {
            return JSON.stringify({ file: "C:\\Test\\WoW\\SuppleCompanionBridge.lua", snapshot: { name: "Alliance Hero", realm: "Normal", level: 30, money: 250000, savedAt: 1798520000, items: [], skills: [{ name: "Mining", rank: 150, maxRank: 300 }], talentNodes: [] } });
          }
          if (args.name === "Horde Hero") {
            return JSON.stringify({ file: "C:\\Test\\WoW\\SuppleCompanionBridge.lua", snapshot: { name: "Horde Hero", realm: "Normal", level: 12, money: 90050, savedAt: 1798520100, items: [], skills: [], talentNodes: [] } });
          }
          if (args.name === "No Money") {
            return JSON.stringify({ file: "C:\\Test\\WoW\\SuppleCompanionBridge.lua", snapshot: { name: "No Money", realm: "Normal", level: 7, savedAt: 1798520200, items: [], skills: [], talentNodes: [] } });
          }
          throw new Error("No saved snapshot for " + args.name + ".");
        }
        return null;
      } } };
    });
    const pullAllPage = await pullAllContext.newPage();
    const pullAllErrors = [];
    pullAllPage.on("pageerror", err => pullAllErrors.push(err.message));
    const pullAllNow = new Date().toISOString();
    const mkPullChar = (id, name, faction, level, currency) => ({
      id, name, faction, race: faction === "horde" ? "orc" : "human", cls: "warrior", role: "dps",
      professions: ["mining"], status: "created", level, gender: "male", talents: {}, talentPlan: [],
      profSkill: {}, checklist: [], notes: "", crafting: { items: [], owned: {} }, currency,
      armory: { region: "us", realm: "Normal" }, updatedAt: pullAllNow
    });
    const pullAllWrapper = {
      exists: true, revision: 1, updatedAt: pullAllNow, pending: false, remote: false,
      document: {
        schema: 1,
        characters: [
          mkPullChar("pa1", "Alliance Hero", "alliance", 20, { gold: 1, silver: 0, copper: 0 }),
          mkPullChar("pa2", "Horde Hero", "horde", 10, { gold: 2, silver: 0, copper: 0 }),
          mkPullChar("pa3", "No Money", "alliance", 5, { gold: 7, silver: 3, copper: 2 }),
          mkPullChar("pa4", "No Snapshot", "alliance", 4, { gold: 4, silver: 0, copper: 0 })
        ],
        tombstones: []
      }
    };
    await pullAllPage.goto(`${base}/index.html`, { waitUntil: "domcontentloaded" });
    await pullAllPage.evaluate(w => localStorage.setItem("wowforever.store.v1", JSON.stringify(w)), pullAllWrapper);
    await pullAllPage.goto(`${base}/index.html`, { waitUntil: "networkidle" });
    await pullAllPage.waitForSelector("#home-pull-all:not([hidden])");
    assert.equal(await pullAllPage.locator("#home-pull-all span").textContent(), "Pull All from Game");
    await pullAllPage.locator("#home-pull-all").click();
    await pullAllPage.waitForFunction(() => {
      const el = document.querySelector("#home-pull-msg");
      return el && !el.hidden && /^Pulled /.test(el.textContent || "");
    }, { timeout: 15000 });
    const pullAllResult = await pullAllPage.evaluate(() => {
      const w = JSON.parse(localStorage.getItem("wowforever.store.v1") || "{}");
      const byName = Object.fromEntries((w.document?.characters || []).map(c => [c.name, c]));
      return {
        message: document.querySelector("#home-pull-msg")?.textContent || "",
        button: document.querySelector("#home-pull-all span")?.textContent || "",
        alliance: { level: byName["Alliance Hero"]?.level, currency: byName["Alliance Hero"]?.currency, profSkill: byName["Alliance Hero"]?.profSkill },
        horde: { level: byName["Horde Hero"]?.level, currency: byName["Horde Hero"]?.currency },
        noMoney: { level: byName["No Money"]?.level, currency: byName["No Money"]?.currency },
        noSnapshot: { level: byName["No Snapshot"]?.level, currency: byName["No Snapshot"]?.currency }
      };
    });
    assert.match(pullAllResult.message, /Pulled 3 of 4 characters/);
    assert.match(pullAllResult.message, /Gold refreshed for 2: 34g 0s 50c total/);
    assert.match(pullAllResult.message, /Not updated \(1\): No Snapshot/);
    assert.equal(pullAllResult.button, "Pull All from Game");
    assert.deepEqual(pullAllResult.alliance, { level: 30, currency: { gold: 25, silver: 0, copper: 0 }, profSkill: { mining: 150 } });
    assert.deepEqual(pullAllResult.horde, { level: 12, currency: { gold: 9, silver: 0, copper: 50 } });
    assert.deepEqual(pullAllResult.noMoney, { level: 7, currency: { gold: 7, silver: 3, copper: 2 } });
    assert.deepEqual(pullAllResult.noSnapshot, { level: 4, currency: { gold: 4, silver: 0, copper: 0 } });
    assert.deepEqual(pullAllErrors, []);
    await pullAllContext.close();
    console.log("ok - Home Pull All from Game updates every character and gold by faction");

    // Home roster: grouped Alliance/Horde, sorted by level, Modern panels aligned.
    const homeContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const homeNow = new Date().toISOString();
    const mkHomeChar = (id, name, faction, race, cls, role, status, level) => ({
      id, name, faction, race, cls, role, professions: ["mining", "blacksmithing"], status, level, gender: "male",
      talents: {}, talentPlan: [], profSkill: {}, checklist: [], notes: "", crafting: { items: [], owned: {} }, updatedAt: homeNow
    });
    const homeChars = [
      mkHomeChar("h1", "Elowen", "alliance", "night-elf", "druid", "healer", "created", 32),
      mkHomeChar("h2", "Supple", "alliance", "human", "warrior", "tank", "created", 24),
      mkHomeChar("h3", "Alaric", "alliance", "dwarf", "paladin", "tank", "created", 18),
      mkHomeChar("h4", "Bree", "alliance", "gnome", "mage", "dps", "planned", 1),
      mkHomeChar("h5", "Zugzug", "horde", "orc", "shaman", "dps", "created", 42),
      mkHomeChar("h6", "Shootie", "horde", "troll", "hunter", "dps", "created", 32),
      mkHomeChar("h7", "Morn", "horde", "undead", "priest", "healer", "created", 28),
      mkHomeChar("h8", "Bearness", "horde", "tauren", "druid", "healer", "planned", 1)
    ];
    const homeWrapper = { exists: true, revision: 1, updatedAt: homeNow, pending: false, remote: false, document: { schema: 1, characters: homeChars, tombstones: [] } };
    await homeContext.addInitScript(({ wrapper }) => {
      try { localStorage.setItem("wowforever.store.v1", JSON.stringify(wrapper)); } catch {}
    }, { wrapper: homeWrapper });
    const homePage = await homeContext.newPage();
    await homePage.goto(`${base}/index.html`);
    await homePage.waitForSelector("a.char-tile");
    const homeClassic = await homePage.evaluate(() => {
      const groups = [...document.querySelectorAll(".page-home .faction-group")];
      return {
        factions: groups.map(g => g.dataset.faction),
        names: Object.fromEntries(groups.map(g => [g.dataset.faction, [...g.querySelectorAll(".tile-name")].map(t => t.textContent.trim())])),
        flat: Boolean(document.querySelector(".page-home .tracked-groups.flat")),
        factionGap: groups.length > 1 ? +(groups[1].getBoundingClientRect().top - groups[0].getBoundingClientRect().bottom).toFixed(1) : 0
      };
    });
    assert.deepEqual(homeClassic.factions, ["alliance", "horde"]);
    assert.deepEqual(homeClassic.names.alliance, ["Elowen", "Supple", "Alaric", "Bree"]);
    assert.deepEqual(homeClassic.names.horde, ["Zugzug", "Shootie", "Morn", "Bearness"]);
    assert.equal(homeClassic.flat, false);
    assert.ok(homeClassic.factionGap >= 15, "faction section gap too small: " + homeClassic.factionGap);
    await homePage.locator('.theme-switch [data-set-theme="modern"]').click();
    await homePage.waitForFunction(() => document.documentElement.dataset.theme === "modern");
    await homePage.waitForTimeout(300);
    const homeModern = await homePage.evaluate(() => {
      const box = el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height }; };
      const sections = [...document.querySelectorAll(".page-home main > section")];
      const plaque = document.querySelector(".page-home main > section:first-child .wc-plaque");
      const rightHead = document.querySelector(".page-home .sec-head h2");
      const modernGroups = [...document.querySelectorAll(".page-home .faction-group")];
      const factionGap = modernGroups.length > 1 ? +(modernGroups[1].getBoundingClientRect().top - modernGroups[0].getBoundingClientRect().bottom).toFixed(1) : 0;
      return { left: box(sections[0]), right: box(sections[1]), plaque: box(plaque), rightHead: box(rightHead), factionGap };
    });
    assert.ok(Math.abs(homeModern.left.top - homeModern.right.top) <= 1.5, JSON.stringify(homeModern));
    assert.ok(Math.abs(homeModern.left.bottom - homeModern.right.bottom) <= 1.5, JSON.stringify(homeModern));
    assert.ok(Math.abs(homeModern.plaque.top - homeModern.rightHead.top) <= 1.5, JSON.stringify(homeModern));
    assert.ok(homeModern.factionGap >= 15, "modern faction section gap too small: " + homeModern.factionGap);
    await homeContext.close();
    console.log("ok - Home groups by faction, sorts by level and aligns both Modern panels");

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
