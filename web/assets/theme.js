/* Appearance switcher: Classic WoW stays the default; Modern adds Light/Dark. */
(function () {
  var root = document.documentElement;
  var THEME_KEY = "supple.theme";
  var MODE_KEY = "supple.mode";
  var HIDE_REMOTE_KEY = "supple.hideRemote";
  var theme = "classic";
  var mode = "light";
  var remoteHidden = false;

  try {
    theme = localStorage.getItem(THEME_KEY) === "modern" ? "modern" : "classic";
    mode = localStorage.getItem(MODE_KEY) === "dark" ? "dark" : "light";
    remoteHidden = localStorage.getItem(HIDE_REMOTE_KEY) === "1";
  } catch (err) {}

  function applyRoot() {
    if (theme === "modern") {
      root.setAttribute("data-theme", "modern");
      root.setAttribute("data-mode", mode);
    } else {
      root.removeAttribute("data-theme");
      root.removeAttribute("data-mode");
    }
  }

  function applyRemoteVisibility() {
    if (remoteHidden) root.setAttribute("data-hide-remote", "true");
    else root.removeAttribute("data-hide-remote");
  }

  function persist(key, value) {
    try { localStorage.setItem(key, value); } catch (err) {}
  }

  applyRoot();
  applyRemoteVisibility();

  function setRemoteFeaturesHidden(hidden) {
    remoteHidden = !!hidden;
    persist(HIDE_REMOTE_KEY, remoteHidden ? "1" : "0");
    applyRemoteVisibility();
    window.dispatchEvent(new CustomEvent("remotevisibilitychange", { detail: { hidden: remoteHidden } }));
  }

  function paintSwitch(box) {
    box.querySelectorAll("[data-set-theme]").forEach(function (btn) {
      btn.setAttribute("aria-pressed", btn.getAttribute("data-set-theme") === theme ? "true" : "false");
    });
    var modePick = box.querySelector(".mode-pick");
    if (modePick) modePick.hidden = theme !== "modern";
    box.querySelectorAll("[data-set-mode]").forEach(function (btn) {
      btn.setAttribute("aria-pressed", btn.getAttribute("data-set-mode") === mode ? "true" : "false");
    });
  }

  function setTheme(next) {
    theme = next === "modern" ? "modern" : "classic";
    persist(THEME_KEY, theme);
    applyRoot();
    var box = document.querySelector(".theme-switch");
    if (box) paintSwitch(box);
    window.dispatchEvent(new CustomEvent("appearancechange", { detail: { theme: theme, mode: mode } }));
  }

  function setMode(next) {
    mode = next === "dark" ? "dark" : "light";
    persist(MODE_KEY, mode);
    applyRoot();
    var box = document.querySelector(".theme-switch");
    if (box) paintSwitch(box);
    window.dispatchEvent(new CustomEvent("appearancechange", { detail: { theme: theme, mode: mode } }));
  }

  function mountSwitch() {
    var nav = document.querySelector(".topnav-inner");
    if (!nav || nav.querySelector(".theme-switch")) return;

    var box = document.createElement("div");
    box.className = "theme-switch";
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Appearance");

    var themePick = document.createElement("div");
    themePick.className = "theme-pick";
    themePick.setAttribute("role", "group");
    themePick.setAttribute("aria-label", "Theme");
    themePick.innerHTML =
      '<button type="button" data-set-theme="classic">Classic</button>' +
      '<button type="button" data-set-theme="modern">Modern</button>';

    var modePick = document.createElement("div");
    modePick.className = "mode-pick";
    modePick.setAttribute("role", "group");
    modePick.setAttribute("aria-label", "Modern colour mode");
    modePick.innerHTML =
      '<button type="button" data-set-mode="light">Light</button>' +
      '<button type="button" data-set-mode="dark">Dark</button>';

    box.appendChild(themePick);
    box.appendChild(modePick);
    box.addEventListener("click", function (event) {
      var btn = event.target.closest("button");
      if (!btn) return;
      if (btn.hasAttribute("data-set-theme")) setTheme(btn.getAttribute("data-set-theme"));
      else if (btn.hasAttribute("data-set-mode")) setMode(btn.getAttribute("data-set-mode"));
    });
    nav.appendChild(box);
    paintSwitch(box);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountSwitch);
  } else {
    mountSwitch();
  }

  window.addEventListener("storage", function (event) {
    if (event.key !== THEME_KEY && event.key !== MODE_KEY) return;
    try {
      theme = localStorage.getItem(THEME_KEY) === "modern" ? "modern" : "classic";
      mode = localStorage.getItem(MODE_KEY) === "dark" ? "dark" : "light";
    } catch (err) {}
    applyRoot();
    var box = document.querySelector(".theme-switch");
    if (box) paintSwitch(box);
  });

  window.addEventListener("storage", function (event) {
    if (event.key !== HIDE_REMOTE_KEY) return;
    try { remoteHidden = localStorage.getItem(HIDE_REMOTE_KEY) === "1"; } catch (err) {}
    applyRemoteVisibility();
    window.dispatchEvent(new CustomEvent("remotevisibilitychange", { detail: { hidden: remoteHidden } }));
  });

  window.Appearance = {
    get theme() { return theme; },
    get mode() { return mode; },
    setTheme: setTheme,
    setMode: setMode
  };
  window.RemoteVisibility = {
    get hidden() { return remoteHidden; },
    setHidden: setRemoteFeaturesHidden
  };
  window.setRemoteFeaturesHidden = setRemoteFeaturesHidden;
})();
