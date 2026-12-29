/* Shared character store.
   Uses the Rust storage commands in the desktop app and localStorage in a
   plain browser preview. Pages read and write one character array here. */
(function(){
  const invoke = window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__?.invoke;
  const inTauri = typeof invoke === "function";
  const LEGACY_KEY = typeof CHARACTERS_KEY !== "undefined" ? CHARACTERS_KEY : "wowforever.characters.v1";
  const PREVIEW_KEY = "wowforever.store.v1";
  const EMPTY_DOC = () => ({ schema: 1, characters: [], tombstones: [] });

  let doc = EMPTY_DOC();
  let exists = false;
  let revision = 0;
  let updatedAt = null;
  let pending = false;
  let remoteAvailable = false;
  let syncInfo = {
    configured: false,
    ok: false,
    message: "",
    lastSyncedAt: null,
    lastError: null,
    pending: false,
    conflicts: []
  };
  let initPromise = null;
  let saveQueue = Promise.resolve();
  let localGeneration = 0;
  let syncPromise = null;
  let pushPromise = null;
  let syncTimer = null;
  let saveError = "";
  let dismissedConflictKey = "";
  let shownConflictKey = "";

  function clone(value){
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }

  function nowIso(){
    return new Date().toISOString();
  }

  function parsePayload(value){
    if (!value) return {};
    if (typeof value === "string"){
      try { return JSON.parse(value); }
      catch { throw new Error("Storage returned invalid JSON."); }
    }
    return value;
  }

  function normalizeDoc(value){
    if (!value || typeof value !== "object" || Array.isArray(value)) return EMPTY_DOC();
    return {
      schema: Number.isFinite(Number(value.schema)) ? Number(value.schema) : 1,
      characters: Array.isArray(value.characters) ? value.characters : [],
      tombstones: Array.isArray(value.tombstones) ? value.tombstones : []
    };
  }

  function parseConflicts(value){
    if (!Array.isArray(value)) return [];
    return value.map(item => {
      if (typeof item === "string") return { id: item, name: item };
      if (!item || typeof item !== "object") return null;
      const id = String(item.id || "");
      const name = String(item.name || id || "Character");
      return id || name ? { id, name } : null;
    }).filter(Boolean);
  }

  function readLegacy(){
    try {
      const raw = localStorage.getItem(LEGACY_KEY);
      if (!raw) return null;
      const list = JSON.parse(raw);
      return Array.isArray(list) && list.length ? list : null;
    } catch {
      return null;
    }
  }

  function removeLegacy(){
    try { localStorage.removeItem(LEGACY_KEY); } catch {}
  }

  function readPreview(){
    try {
      const raw = localStorage.getItem(PREVIEW_KEY);
      if (raw){
        const wrapper = JSON.parse(raw);
        applyPayload(wrapper);
        return true;
      }
    } catch {}
    const legacy = readLegacy();
    if (legacy){
      doc = { schema: 1, characters: clone(legacy), tombstones: [] };
      exists = true;
      return true;
    }
    return false;
  }

  function writePreview(){
    const wrapper = {
      exists: true,
      revision,
      updatedAt,
      pending,
      remote: false,
      document: doc
    };
    try {
      localStorage.setItem(PREVIEW_KEY, JSON.stringify(wrapper));
      localStorage.setItem(LEGACY_KEY, JSON.stringify(doc.characters));
    } catch {
      saveError = "Storage blocked. Changes last for this session only.";
      emit("store-error", { detail: saveError });
    }
  }

  function emit(name, detail){
    window.dispatchEvent(new CustomEvent(name, detail === undefined ? undefined : { detail }));
  }

  function applyPayload(payload, options = {}){
    const replaceDoc = options.replaceDoc !== false;
    exists = payload.exists !== false && (payload.exists === true || exists);
    if (payload.revision !== undefined) revision = Number(payload.revision) || 0;
    if (payload.updatedAt !== undefined) updatedAt = payload.updatedAt || null;
    if (payload.pending !== undefined) pending = !!payload.pending;
    if (payload.remote !== undefined) remoteAvailable = !!payload.remote;
    if (payload.sync){
      syncInfo = {
        configured: !!payload.sync.configured,
        ok: !!payload.sync.ok,
        message: payload.sync.message || "",
        lastSyncedAt: payload.sync.lastSyncedAt || null,
        lastError: payload.sync.lastError || null,
        pending: !!payload.pending,
        conflicts: parseConflicts(payload.sync.conflicts)
      };
    }
    if (replaceDoc && payload.document !== undefined){
      doc = normalizeDoc(payload.document);
    }
  }

  function applyMeta(payload){
    exists = payload.exists !== false && (payload.exists === true || exists);
    if (payload.revision !== undefined) revision = Number(payload.revision) || 0;
    if (payload.updatedAt !== undefined) updatedAt = payload.updatedAt || null;
    if (payload.pending !== undefined) pending = !!payload.pending;
    if (payload.remote !== undefined) remoteAvailable = !!payload.remote;
    if (payload.sync){
      syncInfo = {
        configured: !!payload.sync.configured,
        ok: !!payload.sync.ok,
        message: payload.sync.message || "",
        lastSyncedAt: payload.sync.lastSyncedAt || null,
        lastError: payload.sync.lastError || null,
        pending: !!payload.pending,
        conflicts: parseConflicts(payload.sync.conflicts)
      };
    }
  }

  function buildStampedDoc(list){
    const nextChars = clone(list);
    const now = nowIso();
    const oldById = new Map(doc.characters.map(c => [c.id, c]));
    const tombstones = clone(doc.tombstones || []);
    const seen = new Set();

    const stamped = nextChars.map(c => {
      const copy = c && typeof c === "object" ? c : {};
      const old = oldById.get(copy.id);
      if (!old || JSON.stringify(old) !== JSON.stringify(copy)){
        copy.updatedAt = now;
      }
      seen.add(copy.id);
      return copy;
    });

    oldById.forEach((old, id) => {
      if (seen.has(id)) return;
      const existing = tombstones.find(t => t && t.id === id);
      if (existing) existing.updatedAt = now;
      else tombstones.push({ id, updatedAt: now });
    });

    const liveTombstones = tombstones.filter(t => t && !seen.has(t.id));
    return {
      schema: doc.schema || 1,
      characters: stamped,
      tombstones: liveTombstones
    };
  }

  function enqueueSave(){
    const generation = localGeneration;
    const snapshot = clone(doc);
    saveQueue = saveQueue.then(async () => {
      if (!inTauri){
        exists = true;
        revision += 1;
        updatedAt = nowIso();
        pending = false;
        writePreview();
        renderSyncStatus();
        emit("store-saved", { pending: pending });
        return;
      }
      const res = parsePayload(await invoke("save_store", { document: JSON.stringify(snapshot) }));
      applyMeta(res);
      if (localGeneration === generation && res.document !== undefined){
        doc = normalizeDoc(res.document);
      }
      saveError = "";
      if (res.remote) scheduleSync();
      else removeLegacy();
      renderSyncStatus();
      emit("store-saved", { pending: pending });
    }).catch(err => {
      saveError = err?.message || String(err);
      emit("store-error", { detail: `Could not save data: ${saveError}` });
    });
    return saveQueue;
  }

  function scheduleSync(){
    if (!remoteAvailable) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncNow().catch(() => {});
    }, 700);
  }

  async function runSync(){
    if (!inTauri || !remoteAvailable){
      const current = getMeta();
      return { ok: false, message: "Remote host sync is not available in this build.", changed: false, meta: current };
    }
    await saveQueue.catch(() => {});
    const generation = localGeneration;
    const before = JSON.stringify(doc);
    const res = parsePayload(await invoke("sync_store"));
    applyMeta(res);
    let changed = false;
    if (localGeneration === generation && res.document !== undefined){
      doc = normalizeDoc(res.document);
      changed = before !== JSON.stringify(doc);
    }
    if (res.sync && res.sync.ok){
      saveError = "";
      pending = false;
    }
    renderSyncStatus();
    emit("store-sync", { sync: syncInfo, changed });
    if (changed) emit("store-updated", { detail: { changed: true } });
    return {
      ok: !!(res.sync && res.sync.ok),
      message: res.sync?.message || "",
      changed,
      meta: getMeta()
    };
  }

  function syncNow(){
    if (syncPromise) return syncPromise;
    syncPromise = runSync().finally(() => { syncPromise = null; });
    return syncPromise;
  }

  async function runPush(){
    if (!inTauri || !remoteAvailable){
      const current = getMeta();
      return { ok: false, message: "Remote host sync is not available in this build.", changed: false, meta: current };
    }
    await saveQueue.catch(() => {});
    const generation = localGeneration;
    const before = JSON.stringify(doc);
    const res = parsePayload(await invoke("push_store"));
    applyMeta(res);
    let changed = false;
    if (localGeneration === generation && res.document !== undefined){
      doc = normalizeDoc(res.document);
      changed = before !== JSON.stringify(doc);
    }
    if (res.sync && res.sync.ok){
      saveError = "";
      pending = false;
    }
    renderSyncStatus();
    emit("store-sync", { sync: syncInfo, changed });
    if (changed) emit("store-updated", { detail: { changed: true } });
    return {
      ok: !!(res.sync && res.sync.ok),
      message: res.sync?.message || "",
      changed,
      meta: getMeta()
    };
  }

  async function pushNow(){
    if (syncPromise) {
      try { await syncPromise; } catch {}
    }
    if (pushPromise) return pushPromise;
    pushPromise = runPush().finally(() => { pushPromise = null; });
    return pushPromise;
  }

  function getMeta(){
    return {
      inTauri,
      remote: remoteAvailable,
      exists,
      revision,
      updatedAt,
      pending,
      sync: { ...syncInfo, pending },
      lastError: saveError
    };
  }

  function ensureSyncNotice(){
    let el = document.getElementById("sync-notice");
    if (el) return el;
    el = document.createElement("div");
    el.id = "sync-notice";
    el.className = "sync-notice";
    el.setAttribute("role", "alert");
    el.hidden = true;
    const text = document.createElement("div");
    text.className = "sync-notice-text";
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "sync-notice-close";
    dismiss.textContent = "Dismiss";
    dismiss.addEventListener("click", () => {
      dismissedConflictKey = shownConflictKey;
      el.hidden = true;
    });
    el.appendChild(text);
    el.appendChild(dismiss);
    document.body.appendChild(el);
    return el;
  }

  function renderSyncStatus(){
    const pill = document.getElementById("sync-pill");
    const meta = getMeta();
    if (!meta.remote){
      if (pill){
        pill.hidden = true;
        pill.className = "sync-pill";
        pill.textContent = "";
        pill.removeAttribute("title");
        pill.removeAttribute("aria-label");
      }
      const notice = document.getElementById("sync-notice");
      if (notice) notice.hidden = true;
      return;
    }

    const sync = meta.sync || {};
    const conflicts = Array.isArray(sync.conflicts) ? sync.conflicts : [];
    if (!conflicts.length) dismissedConflictKey = "";

    let state = "local";
    let label = "Local only";
    let title = "No host configured. Changes stay on this device.";
    if (!sync.configured){
      state = "local";
      label = "Local only";
      title = "No host configured. Changes stay on this device.";
    } else if (sync.lastError){
      state = "offline";
      label = "Offline";
      title = `Host unavailable.${meta.pending ? " Local changes are waiting to sync." : ""} ${sync.lastError}`.trim();
    } else if (conflicts.length){
      state = "conflict";
      label = "Conflict";
      title = "A character changed on two devices. The newer change was kept. Open Host Connection to review.";
    } else if (meta.pending){
      state = "pending";
      label = "Pending";
      title = "Changes saved locally and waiting to sync.";
    } else if (sync.ok){
      state = "synced";
      label = "Synced";
      title = "Synced with host.";
      if (sync.lastSyncedAt){
        const when = new Date(sync.lastSyncedAt);
        if (!isNaN(when.getTime())){
          title = `Synced with host. Last sync ${when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`;
        }
      }
    } else {
      state = "pending";
      label = "Syncing";
      title = "Checking the host for changes.";
    }

    if (pill){
      pill.hidden = false;
      pill.className = `sync-pill ${state}`;
      pill.textContent = label;
      pill.title = title;
      pill.href = "settings.html#remote-h";
      pill.setAttribute("aria-label", `${label}. ${title}`);
    }

    const key = conflicts.map(item => `${item.id}:${item.name}`).join("|");
    const notice = document.getElementById("sync-notice");
    if (conflicts.length && key !== dismissedConflictKey){
      const el = ensureSyncNotice();
      const names = conflicts.map(item => item.name || item.id).filter(Boolean);
      const who = names.length ? names.join(", ") : "A character";
      el.querySelector(".sync-notice-text").textContent = `Sync conflict: ${who} changed on this device and on the host. The newer change was kept. Check the other device if you expected different changes.`;
      shownConflictKey = key;
      el.hidden = false;
    } else if (notice){
      notice.hidden = true;
    }
  }

  async function init(){
    if (initPromise) return initPromise;
    initPromise = (async () => {
      if (!inTauri){
        readPreview();
        renderSyncStatus();
        return AppStore;
      }
      try {
        const payload = parsePayload(await invoke("load_store"));
        applyPayload(payload, { replaceDoc: true });
        renderSyncStatus();
        if (!payload.exists){
          const legacy = readLegacy();
          if (legacy){
            doc = EMPTY_DOC();
            writeCharacters(legacy);
            await saveQueue.catch(() => {});
            if (!saveError) removeLegacy();
          }
        }
        if (remoteAvailable){
          try {
            const synced = parsePayload(await invoke("sync_store"));
            applyMeta(synced);
            if (synced.document !== undefined) doc = normalizeDoc(synced.document);
            if (synced.sync && synced.sync.ok) saveError = "";
            if (synced.sync && !synced.sync.ok) saveError = synced.sync.lastError || synced.sync.message || "";
            if (synced.exists) removeLegacy();
          } catch (err){
            saveError = err?.message || String(err);
          }
        }
      } catch (err){
        saveError = err?.message || String(err);
        emit("store-error", { detail: `Could not load data: ${saveError}` });
      }
      renderSyncStatus();
      return AppStore;
    })();
    return initPromise;
  }

  function characters(){
    return clone(doc.characters);
  }

  function writeCharacters(list){
    if (!Array.isArray(list)) return false;
    doc = buildStampedDoc(list);
    exists = true;
    localGeneration += 1;
    enqueueSave();
    return true;
  }

  function flush(){
    return saveQueue.catch(() => {});
  }

  async function remoteGetConfig(){
    if (!inTauri) return { configured: false, url: "", token: "" };
    return parsePayload(await invoke("remote_get_config"));
  }

  async function remoteSaveConfig(url, token){
    if (!inTauri) throw new Error("Remote host settings need the desktop app.");
    const res = parsePayload(await invoke("remote_set_config", { url, token }));
    syncInfo.configured = !!res.configured;
    if (res.configured) remoteAvailable = true;
    renderSyncStatus();
    return res;
  }

  async function remoteTest(url, token){
    if (!inTauri) return { ok: false, message: "Remote host tests need the desktop app." };
    try {
      return parsePayload(await invoke("remote_test", { url, token }));
    } catch (err){
      return { ok: false, message: err?.message || String(err) };
    }
  }

  async function remoteImportAppData(text){
    if (!inTauri) throw new Error("Uploading app data needs the desktop app.");
    await saveQueue.catch(() => {});
    const generation = localGeneration;
    const res = parsePayload(await invoke("remote_import_app_data", { data: text }));
    applyMeta(res);
    if (localGeneration === generation && res.document !== undefined){
      doc = normalizeDoc(res.document);
    }
    if (res.sync && res.sync.ok){
      saveError = "";
      pending = false;
      removeLegacy();
    }
    renderSyncStatus();
    emit("store-sync", { sync: syncInfo, changed: true });
    if (res.document !== undefined) emit("store-updated", { detail: { changed: true } });
    return {
      ok: !!(res.sync && res.sync.ok),
      message: res.sync?.message || "",
      meta: getMeta()
    };
  }

  const AppStore = {
    init,
    characters,
    writeCharacters,
    flush,
    syncNow,
    pushNow,
    getMeta,
    remote: {
      getConfig: remoteGetConfig,
      saveConfig: remoteSaveConfig,
      test: remoteTest,
      importAppData: remoteImportAppData
    }
  };

  window.AppStore = AppStore;
  if (document.readyState === "loading"){
    document.addEventListener("DOMContentLoaded", renderSyncStatus);
  } else {
    renderSyncStatus();
  }
})();
