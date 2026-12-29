/* Shared tracked-character rendering for the home and focused roster pages. */
window.Roster = (() => {
  const esc = value => String(value).replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[ch]));
  const clampLevel = n => Math.min(60, Math.max(1, Math.floor(Number(n) || 1)));
  const statusOf = chr => chr.status === "created" ? "created" : "planned";
  const factionById = id => FACTIONS.find(f => f.id === id);
  const raceById = id => RACES.find(r => r.id === id);
  const classById = id => CLASSES.find(c => c.id === id);
  const roleById = id => ROLES.find(r => r.id === id);

  const sortForRoster = list => [...list].sort((a, b) => {
    const aCreated = statusOf(a) === "created";
    const bCreated = statusOf(b) === "created";
    const aLevel = aCreated ? clampLevel(a.level) : 0;
    const bLevel = bCreated ? clampLevel(b.level) : 0;
    if (aLevel !== bLevel) return bLevel - aLevel;
    if (aCreated !== bCreated) return aCreated ? -1 : 1;
    return String(a.name || "").localeCompare(String(b.name || ""), undefined, { numeric: true, sensitivity: "base" });
  });

  function createCharCard(chr) {
    const race = raceById(chr.race);
    const cls = classById(chr.cls);
    const status = statusOf(chr);
    const isCreated = status === "created";
    const level = isCreated ? clampLevel(chr.level) : null;
    const tp = isCreated ? talentPointsForLevel(level) : 0;
    const fallbackPortrait = race ? racePortrait(race.id, chr.gender) : "";
    const headshot = characterHeadshot(chr) || fallbackPortrait;

    const tile = document.createElement("a");
    tile.className = "char-tile wc-panel";
    tile.href = `character.html?id=${encodeURIComponent(chr.id)}`;
    tile.innerHTML = `
      ${headshot ? `<img class="tile-portrait" src="${esc(headshot)}" data-fallback="${esc(fallbackPortrait)}" alt="">` : ""}
      <span class="tile-body">
        <span class="tile-name">${esc(chr.name || "Unnamed")}</span>
        <span class="tile-meta">${esc(race?.name ?? "?")} ${esc(cls?.name ?? "?")} · ${esc(roleById(chr.role)?.name ?? "?")}</span>
        <span class="tile-status">
          ${isCreated
            ? `<span class="tile-badge created">Created · Lv ${level}</span>`
            : `<span class="tile-badge planned">Planned</span>`}
          ${isCreated ? `<span class="tile-tp">${tp} talent point${tp === 1 ? "" : "s"}</span>` : ""}
          ${chr.armory && chr.armory.href
            ? `<span class="tile-badge armory">${chr.armory.origin === "import" ? "Imported" : "Synced"}</span>`
            : ""}
        </span>
      </span>`;
    return tile;
  }

  function renderStats(list) {
    const total = document.getElementById("stat-total");
    if (!total) return;
    const created = list.filter(c => statusOf(c) === "created").length;
    total.textContent = list.length;
    document.getElementById("stat-created").textContent = created;
    document.getElementById("stat-planned").textContent = list.length - created;
  }

  function emptyState() {
    const p = document.createElement("p");
    p.className = "empty-state";
    p.innerHTML = 'No characters tracked yet. <a href="planner.html">Open the Character Planner</a> to create your first one.';
    return p;
  }

  function equalizeTiles(host) {
    const tiles = [...host.querySelectorAll(".char-tile")];
    if (!tiles.length) return;
    tiles.forEach(tile => { tile.style.minHeight = ""; });
    const tallest = Math.max(...tiles.map(tile => tile.getBoundingClientRect().height));
    if (tallest > 0) {
      tiles.forEach(tile => { tile.style.minHeight = `${Math.ceil(tallest)}px`; });
    }
  }

  function renderFlat(host, list) {
    renderStats(list);
    host.classList.add("flat");
    host.classList.remove("single");
    host.innerHTML = "";
    if (!list.length) {
      host.appendChild(emptyState());
      return;
    }
    const grid = document.createElement("div");
    grid.className = "tracked-list";
    sortForRoster(list).forEach(chr => grid.appendChild(createCharCard(chr)));
    host.appendChild(grid);
    equalizeTiles(host);
  }

  function renderGroups(host, list) {
    renderStats(list);
    host.classList.remove("flat");
    if (!list.length) {
      host.classList.remove("single");
      host.innerHTML = "";
      host.appendChild(emptyState());
      return;
    }
    const sorted = sortForRoster(list);
    const groups = [
      { id: "alliance", name: "Alliance", chars: sorted.filter(c => c.faction === "alliance") },
      { id: "horde", name: "Horde", chars: sorted.filter(c => c.faction === "horde") }
    ];
    const other = sorted.filter(c => c.faction !== "alliance" && c.faction !== "horde");
    if (other.length) groups.push({ id: "other", name: "Other", chars: other });

    const visibleGroups = groups.filter(g => g.chars.length);
    host.classList.toggle("single", visibleGroups.length === 1);
    host.innerHTML = "";
    visibleGroups.forEach(g => {
      const section = document.createElement("section");
      section.className = "faction-group";
      section.dataset.faction = g.id;
      section.setAttribute("aria-labelledby", `group-${g.id}`);

      const head = document.createElement("div");
      head.className = "group-head";
      const icon = factionIcon(g.id);
      head.innerHTML = `
        ${icon ? `<img class="crest" src="${icon}" alt="">` : ""}
        <h3 id="group-${g.id}">${esc(g.name)}</h3>
        <span class="group-count">${g.chars.length} character${g.chars.length === 1 ? "" : "s"}</span>`;

      const grid = document.createElement("div");
      grid.className = "tracked-list";
      const side = Math.round(Math.sqrt(g.chars.length));
      if (g.chars.length >= 4 && side * side === g.chars.length) {
        grid.dataset.cols = "";
        grid.style.setProperty("--cols", String(side));
      }
      g.chars.forEach(chr => grid.appendChild(createCharCard(chr)));

      section.appendChild(head);
      section.appendChild(grid);
      host.appendChild(section);
    });
    equalizeTiles(host);
  }

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      document.querySelectorAll(".tracked-groups").forEach(host => equalizeTiles(host));
    }, 120);
  });
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      document.querySelectorAll(".tracked-groups").forEach(host => equalizeTiles(host));
    });
  }

  return { createCharCard, renderFlat, renderGroups, renderStats, equalizeTiles, sortForRoster, statusOf };
})();
