/* Shared Game Setup panel logic (same commands as the character page).
   Wire it to a toggle button + panel whose ids are "<prefix>game-setup-toggle",
   "<prefix>game-setup", "<prefix>game-path", "<prefix>game-setup-msg",
   "<prefix>game-choose-folder" and "<prefix>game-install-addon". */
(function(){
  function el(prefix, name){
    return document.getElementById(prefix + name);
  }

  function setMessage(els, text, ok){
    if (!els.msg) return;
    els.msg.textContent = text || "";
    els.msg.classList.toggle("ok", !!ok);
  }

  function renderInfo(els, info){
    if (!els.path) return;
    const effective = (info && info.effectivePath) || "";
    els.path.textContent = effective
      ? `${effective}${info.detected ? " (auto-detected)" : ""}`
      : "No WoW Forever folder found. Choose the folder that contains WTF and Interface.";
    if (els.msg && !els.msg.textContent.trim()){
      const parts = [];
      if (effective) parts.push(`Addon: ${info.addonInstalled ? "installed" : "not installed"}`);
      if (effective) parts.push(`Save file: ${info.savedVariablesFound ? "found" : "not found"}`);
      els.msg.textContent = parts.join(" \u00b7 ");
      els.msg.classList.toggle("ok", !!(info.addonInstalled && info.savedVariablesFound));
    }
  }

  async function invokeJson(invoke, command, args){
    const raw = args === undefined ? await invoke(command) : await invoke(command, args);
    if (typeof raw === "string") return raw ? JSON.parse(raw) : raw;
    return raw;
  }

  async function refresh(els, invoke){
    if (!invoke) return null;
    try {
      const info = await invokeJson(invoke, "game_setup_info");
      renderInfo(els, info || {});
      return info;
    } catch (err){
      setMessage(els, (err && err.message) || String(err), false);
      return null;
    }
  }

  async function chooseFolder(els, invoke){
    if (!invoke){
      setMessage(els, "Game setup is available in the desktop app.", false);
      return;
    }
    if (els.choose) els.choose.disabled = true;
    try {
      const chosen = await invoke("choose_game_folder");
      if (!chosen) return;
      const info = await invokeJson(invoke, "set_game_path", { path: chosen });
      if (els.msg) els.msg.textContent = "";
      renderInfo(els, info || {});
      setMessage(els, `WoW folder saved: ${(info && info.effectivePath) || chosen}`, true);
    } catch (err){
      setMessage(els, (err && err.message) || String(err), false);
    } finally {
      if (els.choose) els.choose.disabled = false;
    }
  }

  async function installAddon(els, invoke){
    if (!invoke){
      setMessage(els, "Game setup is available in the desktop app.", false);
      return;
    }
    if (els.install) els.install.disabled = true;
    try {
      const raw = await invoke("install_game_addon");
      setMessage(els, typeof raw === "string" ? raw : "Addon installed.", true);
      const info = await invokeJson(invoke, "game_setup_info");
      renderInfo(els, info || {});
    } catch (err){
      setMessage(els, (err && err.message) || String(err), false);
    } finally {
      if (els.install) els.install.disabled = false;
    }
  }

  function wire({ invoke, prefix = "" } = {}){
    const els = {
      toggle: el(prefix, "game-setup-toggle"),
      panel: el(prefix, "game-setup"),
      path: el(prefix, "game-path"),
      msg: el(prefix, "game-setup-msg"),
      choose: el(prefix, "game-choose-folder"),
      install: el(prefix, "game-install-addon")
    };
    if (!els.panel) return null;
    let open = !els.panel.hidden;
    if (els.toggle){
      els.toggle.setAttribute("aria-expanded", String(open));
      els.toggle.addEventListener("click", async () => {
        open = !open;
        els.panel.hidden = !open;
        els.toggle.setAttribute("aria-expanded", String(open));
        if (open){
          if (els.msg) els.msg.textContent = "";
          await refresh(els, invoke);
        }
      });
    }
    if (els.choose) els.choose.addEventListener("click", () => chooseFolder(els, invoke));
    if (els.install) els.install.addEventListener("click", () => installAddon(els, invoke));
    if (open && invoke) refresh(els, invoke);
    return {
      refresh: () => refresh(els, invoke),
      chooseFolder: () => chooseFolder(els, invoke),
      installAddon: () => installAddon(els, invoke)
    };
  }

  window.GameSetup = { wire };
})();
