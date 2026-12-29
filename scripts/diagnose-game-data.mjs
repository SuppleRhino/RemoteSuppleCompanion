#!/usr/bin/env node
/*
 * Diagnose Pull from Game:
 * compares the characters the app expects with the WoW Forever addon files
 * and SavedVariables snapshots found on this PC.
 *
 * Usage:
 *   node scripts/diagnose-game-data.mjs
 *   node scripts/diagnose-game-data.mjs --app-data "C:\path\to\app-data"
 *   node scripts/diagnose-game-data.mjs --wow "C:\Program Files (x86)\World of Warcraft"
 *   node scripts/diagnose-game-data.mjs --json
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const ADDON_NAME = "SuppleCompanionBridge";
const ADDON_DB = "SuppleCompanionBridgeDB";
const SAVED_FILE = "SuppleCompanionBridge.lua";

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : "";
}
const args = {
  appData: argValue("--app-data"),
  wow: argValue("--wow"),
  json: process.argv.includes("--json"),
  help: process.argv.includes("--help") || process.argv.includes("-h")
};

if (args.help) {
  console.log(`Supple Companion game-data diagnostics

  --app-data <folder>  Companion app-data folder (holds companion-data.json and wow-config.json)
  --wow <folder>       WoW Forever folder (or the World of Warcraft folder that contains _forever_)
  --json               Print machine-readable JSON
`);
  process.exit(0);
}

const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const readText = p => fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "");
const sha256 = p => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const fmtTime = d => {
  const date = d instanceof Date ? d : new Date(d);
  return isNaN(date.getTime()) ? "unknown" : date.toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};
const listDirs = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch { return []; } };
const listFiles = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name); } catch { return []; } };

/* ---------- optional folder resolution ---------- */

function findAppDataDir() {
  const candidates = [];
  if (args.appData) candidates.push(path.resolve(args.appData));
  if (process.env.SUPPLE_APP_DATA) candidates.push(path.resolve(process.env.SUPPLE_APP_DATA));
  candidates.push(path.join(process.cwd(), "app-data"));
  candidates.push(path.join(REPO_ROOT, "app-data"));
  candidates.push(path.join(REPO_ROOT, "dist", "app-data"));
  if (args.appData) return candidates[0];
  return candidates.find(dir => isDir(dir) && ["companion-data.json", "companion-data-cache.json", "wow-config.json"].some(f => isFile(path.join(dir, f)))) || null;
}

function readExpectedCharacters(appDataDir) {
  if (!appDataDir) return null;
  for (const file of ["companion-data.json", "companion-data-cache.json"]) {
    const full = path.join(appDataDir, file);
    if (!isFile(full)) continue;
    try {
      const parsed = JSON.parse(readText(full));
      const doc = parsed?.document ?? parsed;
      const list = Array.isArray(doc?.characters) ? doc.characters : (Array.isArray(parsed) ? parsed : null);
      if (list) {
        return {
          file: full,
          characters: list.map(chr => ({
            name: String(chr?.name || ""),
            realm: chr?.armory?.realm || "",
            status: chr?.status || "",
            level: chr?.level ?? "",
            currency: chr?.currency || null,
            professions: Array.isArray(chr?.professions) ? chr.professions : []
          }))
        };
      }
    } catch (err) {
      return { file: full, characters: [], error: `Could not read ${file}: ${err.message}` };
    }
  }
  return null;
}

function readSavedWowPath(appDataDir) {
  if (!appDataDir) return "";
  const file = path.join(appDataDir, "wow-config.json");
  if (!isFile(file)) return "";
  try { return String(JSON.parse(readText(file))?.path || "").trim(); } catch { return ""; }
}

function normalizeWowPath(raw) {
  let value = String(raw || "").trim().replace(/^"+|"+$/g, "");
  if (!value) return null;
  let p = path.resolve(value);
  if (!isDir(p)) return { input: value, error: `Folder does not exist: ${value}` };
  const hasWtf = dir => isDir(path.join(dir, "WTF")) || isDir(path.join(dir, "Interface"));
  if (isDir(path.join(p, "_forever_"))) {
    const forever = path.join(p, "_forever_");
    if (hasWtf(forever)) return { root: forever, input: value };
  }
  let cur = p;
  for (let i = 0; i < 5; i++) {
    if (hasWtf(cur)) return { root: cur, input: value };
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { input: value, error: "Does not look like a WoW Forever folder (no WTF or Interface folder inside)." };
}

function candidateRoots(savedRaw) {
  const roots = [];
  const add = raw => {
    const res = normalizeWowPath(raw);
    if (res?.root && !roots.includes(res.root)) roots.push(res.root);
  };
  if (savedRaw) add(savedRaw);
  if (process.env.SUPPLE_WOW_DIR) add(process.env.SUPPLE_WOW_DIR);
  for (const key of ["ProgramFiles(x86)", "ProgramFiles", "ProgramW6432"]) {
    if (process.env[key]) add(path.join(process.env[key], "World of Warcraft"));
  }
  for (const drive of ["C", "D", "E", "F", "G", "H"]) {
    for (const sub of ["World of Warcraft", path.join("Games", "World of Warcraft"), path.join("Blizzard", "World of Warcraft")]) {
      add(path.join(`${drive}:\\`, sub));
    }
  }
  return roots;
}

/* ---------- SavedVariables Lua parser ---------- */

function parseLuaDocument(text) {
  let i = 0;
  const s = text;
  const fail = msg => { throw new Error(`${msg} at offset ${i}`); };
  function skip() {
    for (;;) {
      while (i < s.length && /\s/.test(s[i])) i++;
      if (s.startsWith("--", i)) {
        if (s.startsWith("--[[", i)) {
          const end = s.indexOf("]]", i + 4);
          i = end < 0 ? s.length : end + 2;
        } else {
          const nl = s.indexOf("\n", i);
          i = nl < 0 ? s.length : nl + 1;
        }
        continue;
      }
      break;
    }
  }
  function parseString() {
    const quote = s[i++];
    let out = "";
    while (i < s.length) {
      const ch = s[i++];
      if (ch === quote) return out;
      if (ch !== "\\") { out += ch; continue; }
      const esc = s[i++];
      if (esc === "n") out += "\n";
      else if (esc === "r") out += "\r";
      else if (esc === "t") out += "\t";
      else if (esc === "\\" || esc === '"' || esc === "'") out += esc;
      else if (/[0-9]/.test(esc || "")) {
        let digits = esc;
        while (digits.length < 3 && /[0-9]/.test(s[i] || "")) digits += s[i++];
        out += String.fromCharCode(parseInt(digits, 10));
      } else out += esc || "";
    }
    return fail("Unterminated string");
  }
  function parseValue() {
    skip();
    const ch = s[i];
    if (ch === "{") return parseTable();
    if (ch === '"' || ch === "'") return parseString();
    if (ch === "-" || ch === "+" || /[0-9.]/.test(ch || "")) {
      const m = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(s.slice(i));
      if (!m) fail("Bad number");
      i += m[0].length;
      return Number(m[0]);
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
    if (!m) fail("Unexpected token");
    i += m[0].length;
    if (m[0] === "true") return true;
    if (m[0] === "false") return false;
    if (m[0] === "nil") return null;
    return { identifier: m[0] };
  }
  function parseTable() {
    if (s[i] !== "{") fail("Expected {");
    i++;
    const entries = [];
    let nextIndex = 1;
    skip();
    while (i < s.length && s[i] !== "}") {
      skip();
      if (s[i] === "}") break;
      if (s[i] === "[" && s[i + 1] !== "[") {
        i++;
        const key = parseValue();
        skip();
        if (s[i] !== "]") fail("Expected ]");
        i++;
        skip();
        if (s[i] !== "=") fail("Expected =");
        i++;
        const value = parseValue();
        entries.push([key, value]);
      } else {
        const start = i;
        let ident = "";
        if (/[A-Za-z_]/.test(s[i] || "")) {
          const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
          ident = m ? m[0] : "";
          i += ident.length;
          skip();
        }
        if (ident && s[i] === "=") {
          i++;
          entries.push([ident, parseValue()]);
        } else {
          i = start;
          entries.push([nextIndex++, parseValue()]);
        }
      }
      skip();
      if (s[i] === "," || s[i] === ";") i++;
      skip();
    }
    if (s[i] !== "}") fail("Expected }");
    i++;
    if (entries.length && entries.every(([k]) => typeof k === "number")) {
      const arr = [];
      for (const [k, v] of entries) arr[k - 1] = v;
      return arr;
    }
    const obj = {};
    for (const [k, v] of entries) obj[String(k)] = v;
    return obj;
  }
  const document = {};
  skip();
  while (i < s.length) {
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
    if (!m) fail("Expected assignment name");
    i += m[0].length;
    skip();
    if (s[i] !== "=") fail("Expected =");
    i++;
    document[m[0]] = parseValue();
    skip();
    if (s[i] === ";") i++;
    skip();
  }
  return document;
}

/* ---------- filesystem scan ---------- */

function walkFiles(dir, maxDepth = 20, out = []) {
  if (maxDepth < 0) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, maxDepth - 1, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function readTocVersion(tocFile) {
  if (!isFile(tocFile)) return "";
  const m = /^##\s*Version:\s*(.+)$/mi.exec(readText(tocFile));
  return m ? m[1].trim() : "";
}

function readAddonState(addonsTxt) {
  if (!isFile(addonsTxt)) return { found: false, text: "" };
  const line = readText(addonsTxt).split(/\r?\n/).find(row => row.trim().startsWith(`${ADDON_NAME}:`));
  return { found: true, text: line ? line.trim() : "", enabled: Boolean(line && /:\s*enabled\s*$/i.test(line.trim())) };
}

function findSnapshotFiles(root) {
  const found = [];
  const add = file => { if (isFile(file) && !found.includes(file)) found.push(file); };
  const wtf = path.join(root, "WTF");
  const accountRoot = path.join(wtf, "Account");
  add(path.join(wtf, "SavedVariables", SAVED_FILE));
  add(path.join(accountRoot, "SavedVariables", SAVED_FILE));
  for (const account of listDirs(accountRoot)) {
    if (account === "SavedVariables") continue;
    add(path.join(accountRoot, account, "SavedVariables", SAVED_FILE));
    for (const realm of listDirs(path.join(accountRoot, account))) {
      if (realm === "SavedVariables") continue;
      for (const character of listDirs(path.join(accountRoot, account, realm))) {
        add(path.join(accountRoot, account, realm, character, "SavedVariables", SAVED_FILE));
      }
    }
  }
  return found;
}

function snapshotMoney(snap) {
  const nonNegative = value => {
    if (value === null || value === undefined || value === "") return null;
    const number = typeof value === "number" ? value : Number(String(value).trim());
    return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null;
  };
  const fromCopper = copper => ({ gold: Math.floor(copper / 10000), silver: Math.floor((copper % 10000) / 100), copper: copper % 100 });
  if (!snap || typeof snap !== "object") return { moneyRaw: null, moneyCopper: null, currency: null, moneySource: "missing" };
  const money = nonNegative(snap.money);
  if (money !== null) return { moneyRaw: snap.money, moneyCopper: money, currency: fromCopper(money), moneySource: "money" };
  const cur = snap.currency;
  if (cur && typeof cur === "object") {
    const gold = nonNegative(cur.gold);
    const silver = nonNegative(cur.silver);
    const copper = nonNegative(cur.copper);
    if (gold !== null || silver !== null || copper !== null) {
      const total = (gold || 0) * 10000 + (silver || 0) * 100 + (copper || 0);
      return { moneyRaw: snap.money ?? null, moneyCopper: total, currency: fromCopper(total), moneySource: "currency" };
    }
  }
  return { moneyRaw: snap.money ?? null, moneyCopper: null, currency: null, moneySource: "missing" };
}

function fmtGold(currency) {
  return currency ? `${currency.gold}g ${currency.silver}s ${currency.copper}c` : "MISSING";
}

function parseSnapshots(file) {
  const parsed = parseLuaDocument(readText(file));
  const db = parsed[ADDON_DB];
  if (!db || typeof db !== "object") return { file, error: `${ADDON_DB} not found in file` };
  const characters = db.characters;
  if (!characters || typeof characters !== "object") return { file, error: "characters table not found in file" };
  const rows = [];
  const entries = Array.isArray(characters) ? characters.map((value, index) => [String(index + 1), value]) : Object.entries(characters);
  for (const [key, snap] of entries) {
    if (!snap || typeof snap !== "object") continue;
    const skillSummary = Array.isArray(snap.skills)
      ? snap.skills.filter(item => item && item.name).map(item => `${item.name} ${item.rank ?? "?"}${item.maxRank ? `/${item.maxRank}` : ""}`)
      : [];
    const talentNodeSummary = Array.isArray(snap.talentNodes)
      ? snap.talentNodes.filter(item => item && item.name).map(item => `${item.name} ${item.rank ?? "?"}${item.maxRank ? `/${item.maxRank}` : ""}`)
      : [];
    const money = snapshotMoney(snap);
    rows.push({
      key,
      name: String(snap.name || ""),
      firstName: String(snap.firstName || ""),
      realm: String(snap.realm || ""),
      level: Number(snap.level) || 0,
      savedAt: Number(snap.savedAt) || 0,
      moneyRaw: money.moneyRaw === undefined ? null : money.moneyRaw,
      moneyCopper: money.moneyCopper,
      currency: money.currency,
      moneySource: money.moneySource,
      itemStacks: Array.isArray(snap.items) ? snap.items.length : 0,
      skills: skillSummary.length,
      skillSummary,
      talentTabs: Array.isArray(snap.talentTabs) ? snap.talentTabs.length : 0,
      talentNodes: talentNodeSummary.length,
      talentNodeSummary
    });
  }
  return { file, version: db.version ?? null, lastError: db.lastError || "", snapshots: rows };
}

const norm = value => String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
const firstWord = value => norm(value).split(" ")[0] || "";

function matchSnapshot(snapshots, expected) {
  let best = null;
  for (const snap of snapshots) {
    const snapName = norm(snap.name);
    const wanted = norm(expected.name);
    if (!snapName || !wanted) continue;
    let nameRank = 0;
    if (snapName === wanted) nameRank = 2;
    else if (firstWord(snapName) === firstWord(wanted)) nameRank = 1;
    else continue;
    const wantedRealm = norm(expected.realm);
    const snapRealm = norm(snap.realm);
    const realmRank = wantedRealm ? (snapRealm === wantedRealm ? 2 : (snapRealm ? 0 : 1)) : 0;
    const score = nameRank * 3 + realmRank;
    if (!best || score > best.score || (score === best.score && snap.savedAt >= best.snapshot.savedAt)) {
      best = { snapshot: snap, score, nameRank, realmRank };
    }
  }
  return best;
}

/* ---------- run ---------- */

const appDataDir = findAppDataDir();
const expectedInfo = readExpectedCharacters(appDataDir);
const savedWowRaw = readSavedWowPath(appDataDir);
let wowResolution = args.wow ? normalizeWowPath(args.wow) : (savedWowRaw ? normalizeWowPath(savedWowRaw) : null);
let wowRoot = wowResolution?.root || "";
if (!wowRoot) {
  for (const root of candidateRoots(savedWowRaw)) {
    if (normalizeWowPath(root)?.root) { wowRoot = root; wowResolution = { root, input: root, detected: true }; break; }
  }
}
const report = {
  appDataDir,
  expected: expectedInfo,
  savedWowConfigPath: savedWowRaw,
  wow: wowResolution,
  accounts: [],
  snapshotFiles: [],
  snapshots: [],
  matching: [],
  addon: null,
  newestWtfFile: null,
  findings: []
};

if (wowRoot) {
  const installedDir = path.join(wowRoot, "Interface", "AddOns", ADDON_NAME);
  const installedLua = path.join(installedDir, "SuppleCompanionBridge.lua");
  const installedToc = path.join(installedDir, "SuppleCompanionBridge.toc");
  const bundledDir = path.join(REPO_ROOT, "addon", ADDON_NAME);
  const bundledLua = path.join(bundledDir, "SuppleCompanionBridge.lua");
  const bundledToc = path.join(bundledDir, "SuppleCompanionBridge.toc");
  report.addon = {
    dir: installedDir,
    installed: isFile(installedLua) && isFile(installedToc),
    installedVersion: readTocVersion(installedToc),
    installedLuaMtime: isFile(installedLua) ? new Date(fs.statSync(installedLua).mtimeMs).toISOString() : null,
    luaHash: isFile(installedLua) ? sha256(installedLua) : null,
    bundledDir,
    bundledAvailable: isFile(bundledLua) && isFile(bundledToc),
    bundledVersion: readTocVersion(bundledToc),
    bundledLuaHash: isFile(bundledLua) ? sha256(bundledLua) : null
  };
  report.addon.matchesBundle = Boolean(report.addon.installed && report.addon.bundledAvailable &&
    report.addon.luaHash === report.addon.bundledLuaHash && report.addon.installedVersion === report.addon.bundledVersion);

  const wtf = path.join(wowRoot, "WTF");
  const wtfFiles = walkFiles(wtf);
  if (wtfFiles.length) {
    const newest = wtfFiles.map(file => ({ file, mtime: fs.statSync(file).mtimeMs })).sort((a, b) => b.mtime - a.mtime)[0];
    report.newestWtfFile = { file: newest.file, mtime: new Date(newest.mtime).toISOString() };
  }

  const accountRoot = path.join(wtf, "Account");
  for (const account of listDirs(accountRoot)) {
    if (account === "SavedVariables") continue;
    const accountDir = path.join(accountRoot, account);
    const svDir = path.join(accountDir, "SavedVariables");
    const expectedFile = path.join(svDir, SAVED_FILE);
    const luaFiles = listFiles(svDir).filter(name => name.toLowerCase().endsWith(".lua"));
    const characterFolders = [];
    for (const realm of listDirs(accountDir)) {
      if (realm === "SavedVariables") continue;
      for (const character of listDirs(path.join(accountDir, realm))) {
        const charDir = path.join(accountDir, realm, character);
        const addonsTxt = path.join(charDir, "AddOns.txt");
        const state = readAddonState(addonsTxt);
        const perCharSaved = path.join(charDir, "SavedVariables", SAVED_FILE);
        characterFolders.push({
          folder: `${realm}\\${character}`,
          fullName: character.replace(/-/g, " "),
          hasAddonsTxt: state.found,
          addonEnabled: Boolean(state.enabled),
          hasPerCharacterSavedFile: isFile(perCharSaved)
        });
      }
    }
    report.accounts.push({
      account,
      expectedSavedFile: expectedFile,
      savedFileExists: isFile(expectedFile),
      savedVariablesDir: svDir,
      luaFileCount: luaFiles.length,
      otherLuaFiles: luaFiles.filter(name => name !== SAVED_FILE).sort(),
      characterFolders
    });
  }

  for (const file of findSnapshotFiles(wowRoot)) {
    const parsed = parseSnapshots(file);
    report.snapshotFiles.push({ file, error: parsed.error || "", snapshots: parsed.snapshots?.length || 0 });
    if (!parsed.error) {
      report.snapshots.push(...parsed.snapshots.map(snap => ({ ...snap, file })));
    }
  }

  if (expectedInfo?.characters?.length) {
    for (const expected of expectedInfo.characters) {
      const best = matchSnapshot(report.snapshots, expected);
      report.matching.push({
        expected: { name: expected.name, realm: expected.realm, status: expected.status, level: expected.level, currency: expected.currency },
        matched: best ? {
          file: best.snapshot.file,
          key: best.snapshot.key,
          name: best.snapshot.name,
          realm: best.snapshot.realm,
          level: best.snapshot.level,
          savedAt: best.snapshot.savedAt,
          moneyRaw: best.snapshot.moneyRaw,
          moneyCopper: best.snapshot.moneyCopper,
          currency: best.snapshot.currency,
          moneySource: best.snapshot.moneySource,
          score: best.score,
          nameRank: best.nameRank
        } : null
      });
    }
  }

  // Summarise the likely cause.
  const now = Date.now();
  const addonInstalledAt = report.addon.installedLuaMtime ? new Date(report.addon.installedLuaMtime).getTime() : 0;
  const newestWtfAt = report.newestWtfFile ? new Date(report.newestWtfFile.mtime).getTime() : 0;
  if (!report.addon.installed) {
    report.findings.push("The addon is not installed in Interface\\AddOns\\SuppleCompanionBridge. Use Game Setup -> Install Addon.");
  } else if (report.addon.bundledAvailable && !report.addon.matchesBundle) {
    report.findings.push(`The installed addon is ${report.addon.installedVersion || "unknown"}, but this repo expects ${report.addon.bundledVersion || "a newer build"}. Install the addon again from the updated app.`);
  }
  if (!report.snapshots.length) {
    report.findings.push("No SuppleCompanionBridge.lua with character snapshots was found in WTF. The addon has not saved data on this PC yet.");
    if (newestWtfAt && addonInstalledAt && newestWtfAt < addonInstalledAt) {
      report.findings.push(`WoW's WTF folder was last written ${fmtTime(newestWtfAt)}, before the addon was installed ${fmtTime(addonInstalledAt)}. Restart WoW after installing the addon, enable Supple Companion Bridge at character select, log in, then /reload or log out and pull again.`);
    }
  } else if (report.matching.length && report.matching.every(row => row.matched)) {
    report.findings.push("The addon data matches the expected character names. Pull from Game should work.");
  } else if (report.matching.length) {
    const missing = report.matching.filter(row => !row.matched).map(row => row.expected.name);
    report.findings.push(`Addon snapshots were found, but no snapshot matched: ${missing.join(", ")}. Check the character name spelling, or that the character has logged in with Supple Companion Bridge enabled.`);
  }
  if (report.matching.length) {
    const noMoney = report.matching.filter(row => row.matched && row.matched.moneySource === "missing").map(row => row.expected.name);
    const zeroMoney = report.matching.filter(row => row.matched && row.matched.moneyCopper === 0).map(row => row.expected.name);
    const positive = report.matching.filter(row => row.matched && row.matched.moneyCopper > 0).length;
    if (noMoney.length) {
      report.findings.push(`Snapshots have no money value (missing field) for: ${noMoney.join(", ")}. The addon did not capture gold for those characters yet. Log into each one with Supple Companion Bridge enabled, run /reload or log out, then pull again.`);
    }
    if (zeroMoney.length) {
      report.findings.push(`The addon saved money = 0 for: ${zeroMoney.join(", ")}. If those characters have gold, check in game with /run print(GetMoney()) after logging into one of them. If that prints 0 or errors, the addon's GetMoney() call is returning no value on WoW Forever; if it prints a number, the snapshot is stale (saved before that session) or the wrong snapshot matched.`);
    }
    if (positive > 0 && (noMoney.length || zeroMoney.length)) {
      report.findings.push(`Gold is present for ${positive} of ${report.matching.filter(row => row.matched).length} matched characters; the rest are missing or zero in the addon snapshot itself.`);
    }
  }
} else {
  report.findings.push("No WoW Forever folder was found. Pass --wow \"C:\\Program Files (x86)\\World of Warcraft\" (or the _forever_ folder).");
}

if (args.json) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

const line = text => console.log(text);
line("=== Supple Companion: Pull from Game diagnostics ===");
line("");
line("App data folder: " + (appDataDir || "not found (pass --app-data <folder>)"));
if (report.expected?.error) line("  " + report.expected.error);
if (report.expected?.characters?.length) {
  line(`Characters expected by the app (${report.expected.file}):`);
  for (const chr of report.expected.characters) {
    line(`  - ${chr.name || "(no name)"}${chr.realm ? ` [${chr.realm}]` : ""}${chr.status ? ` (${chr.status}${chr.level ? `, Lv ${chr.level}` : ""})` : ""}`);
  }
} else if (report.expected) {
  line("  No tracked characters found in companion-data.json yet.");
} else {
  line("  No companion-data.json / companion-data-cache.json found, so expected names cannot be read.");
}
line("");
line("WoW config path: " + (savedWowRaw || "(wow-config.json not found)"));
line("WoW Forever root: " + (wowRoot || "NOT FOUND"));
if (wowResolution?.error) line("  " + wowResolution.error);
if (wowRoot) {
  line("");
  line("Addon:");
  const addon = report.addon;
  line("  Installed: " + (addon.installed ? `yes, version ${addon.installedVersion || "unknown"}` : "NO") + `  ->  ${addon.dir}`);
  if (addon.installed) line(`  Installed Lua: ${addon.luaHash} (written ${fmtTime(addon.installedLuaMtime)})`);
  if (addon.bundledAvailable) {
    line("  Current bundled addon in this repo: " + `version ${addon.bundledVersion || "unknown"}, ${addon.bundledLuaHash}`);
    line("  Installed matches bundled: " + (addon.matchesBundle ? "yes" : "NO"));
  } else {
    line("  Bundled addon files not found next to this script; compare the version shown in Game Setup.");
  }
  line("");
  line("SavedVariables and WoW character folders:");
  line(`  WTF newest file: ${report.newestWtfFile ? fmtTime(report.newestWtfFile.mtime) + "  " + report.newestWtfFile.file : "none"}`);
  if (!report.accounts.length) line("  No account folders under WTF\\Account.");
  for (const acct of report.accounts) {
    line(`  Account ${acct.account}:`);
    line(`    Expected addon file: ${acct.expectedSavedFile}`);
    line(`      ${acct.savedFileExists ? "FOUND" : "MISSING"}`);
    line(`    Account SavedVariables: ${acct.luaFileCount} .lua file(s), ${acct.luaFileCount - (acct.savedFileExists ? 1 : 0)} other than ${SAVED_FILE}`);
    if (acct.characterFolders.length) {
      line("    WoW character folders found (per-character data; NOT where this addon writes):");
      for (const chr of acct.characterFolders) {
        const addonState = !chr.hasAddonsTxt ? "AddOns.txt missing" : (chr.addonEnabled ? "Supple Companion Bridge enabled" : "Supple Companion Bridge not enabled");
        line(`      - ${chr.folder}  ->  full name "${chr.fullName}"  [${addonState}${chr.hasPerCharacterSavedFile ? "; per-character SavedVariables file present" : ""}]`);
      }
    } else {
      line("    No WoW character folders found.");
    }
  }
  line("");
  line("Addon snapshots found:");
  if (!report.snapshotFiles.length) {
    line("  None. No SuppleCompanionBridge.lua exists anywhere under WTF.");
  } else {
    for (const entry of report.snapshotFiles) {
      line(`  ${entry.error ? "ERROR" : "OK"}  ${entry.file}${entry.error ? "  ->  " + entry.error : `  (${entry.snapshots} snapshot(s))`}`);
    }
    for (const snap of report.snapshots) {
      const moneyNote = snap.moneySource === "missing"
        ? "gold=MISSING"
        : `gold=${fmtGold(snap.currency)} (money=${JSON.stringify(snap.moneyRaw)}, copper=${snap.moneyCopper}, source=${snap.moneySource})`;
      line(`  - key="${snap.key}" name="${snap.name}"${snap.firstName ? ` firstName="${snap.firstName}"` : ""} realm="${snap.realm}" level=${snap.level} savedAt=${snap.savedAt ? fmtTime(snap.savedAt * 1000) : "unknown"} ${moneyNote} (${snap.itemStacks} item stacks, ${snap.skills} skills, ${snap.talentTabs} talent tabs, ${snap.talentNodes} trait talents)`);
      if (snap.skillSummary.length) line(`      skills: ${snap.skillSummary.join(", ")}`);
      if (snap.talentNodeSummary.length) line(`      talents: ${snap.talentNodeSummary.join(", ")}`);
    }
  }
  if (report.matching.length) {
    line("");
    line("Expected vs saved snapshots:");
    for (const row of report.matching) {
      if (row.matched) {
        line(`  MATCH  ${row.expected.name}${row.expected.realm ? ` [${row.expected.realm}]` : ""}  ->  "${row.matched.name}" [${row.matched.realm}] (${row.matched.nameRank === 2 ? "full name" : "first name only"}, Lv ${row.matched.level}, saved ${row.matched.savedAt ? fmtTime(row.matched.savedAt * 1000) : "unknown"}, addon gold=${fmtGold(row.matched.currency)}, companion gold=${fmtGold(row.expected.currency)})`);
      } else {
        line(`  NO MATCH  ${row.expected.name}${row.expected.realm ? ` [${row.expected.realm}]` : ""}  ->  no snapshot with that first name`);
      }
    }
  }
}
line("");
line("Findings:");
for (const finding of report.findings) line("  * " + finding);
