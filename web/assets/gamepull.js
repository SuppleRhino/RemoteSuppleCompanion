/* Shared mapping from a WoW Forever addon snapshot to a character patch.
   Used by the character page (single Pull from Game) and Home (Pull All from Game). */
(function(){
  const FALLBACK_PRIMARY = [
    { id: "alchemy", name: "Alchemy" }, { id: "blacksmithing", name: "Blacksmithing" },
    { id: "enchanting", name: "Enchanting" }, { id: "engineering", name: "Engineering" },
    { id: "leatherworking", name: "Leatherworking" }, { id: "tailoring", name: "Tailoring" },
    { id: "herbalism", name: "Herbalism" }, { id: "mining", name: "Mining" }, { id: "skinning", name: "Skinning" }
  ];
  const SECONDARY_PROFS = [
    { id: "cooking", name: "Cooking" }, { id: "fishing", name: "Fishing" }, { id: "first-aid", name: "First Aid" }
  ];

  const clampLevel = n => Math.min(60, Math.max(1, Math.floor(Number(n) || 1)));
  const clampSkill = n => Math.min(300, Math.max(0, Math.floor(Number(n) || 0)));
  const clean = value => String(value == null ? "" : value).trim();
  const talentKey = value => String(value || "").toLowerCase().normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "");

  function primaryProfessions(){
    return (typeof PROFESSIONS !== "undefined" && Array.isArray(PROFESSIONS)) ? PROFESSIONS : FALLBACK_PRIMARY;
  }

  function classTreesFor(cls){
    try {
      return (typeof TALENT_DATA !== "undefined" && TALENT_DATA.classes[cls] && TALENT_DATA.classes[cls].trees) || [];
    } catch {
      return [];
    }
  }

  function classNameFor(cls){
    try {
      if (typeof CLASSES !== "undefined" && Array.isArray(CLASSES)){
        const found = CLASSES.find(c => c.id === cls);
        if (found && found.name) return found.name;
      }
    } catch {}
    return cls;
  }

  function nonNegativeInt(value){
    if (value === null || value === undefined || value === "") return null;
    const number = typeof value === "number" ? value : Number(String(value).trim());
    if (!Number.isFinite(number) || number < 0) return null;
    return Math.floor(number);
  }

  function fromCopper(total){
    const copper = Math.max(0, Math.floor(Number(total) || 0));
    return { gold: Math.floor(copper / 10000), silver: Math.floor((copper % 10000) / 100), copper: copper % 100 };
  }

  function toCopper(currency){
    if (!currency || typeof currency !== "object") return 0;
    return Math.max(0, Math.floor(Number(currency.gold) || 0)) * 10000
      + Math.max(0, Math.floor(Number(currency.silver) || 0)) * 100
      + Math.max(0, Math.floor(Number(currency.copper) || 0));
  }

  /* The addon saves gold as `money` in copper. Older or hand-made snapshots may
     hold numeric strings or a { gold, silver, copper } object instead. A missing
     or invalid value returns null so an existing currency is never overwritten. */
  function currencyFromSnapshot(snap){
    if (!snap || typeof snap !== "object") return null;
    const money = nonNegativeInt(snap.money);
    if (money !== null) return fromCopper(money);
    const cur = snap.currency;
    if (cur && typeof cur === "object"){
      const gold = nonNegativeInt(cur.gold);
      const silver = nonNegativeInt(cur.silver);
      const copper = nonNegativeInt(cur.copper);
      if (gold !== null || silver !== null || copper !== null){
        return fromCopper((gold || 0) * 10000 + (silver || 0) * 100 + (copper || 0));
      }
    }
    return null;
  }

  function buildPatch(chr, snap, meta = {}){
    chr = chr || {};
    snap = snap || {};
    const patch = {};
    const summary = {
      currency: null, goldCopper: 0, itemStacks: 0, skillsCount: 0, profCount: 0,
      talentCount: 0, talentNote: "", talentWarning: "", skillWarning: ""
    };

    const level = Number(snap.level);
    if (Number.isFinite(level) && level > 0){
      patch.status = "created";
      patch.level = clampLevel(level);
    }

    // Gold: always prefer the snapshot's money (copper) and leave existing
    // currency alone when the snapshot has no usable gold value.
    const currency = currencyFromSnapshot(snap);
    if (currency){
      patch.currency = currency;
      summary.currency = currency;
      summary.goldCopper = toCopper(currency);
    }

    const skills = Array.isArray(snap.skills) ? snap.skills : [];
    summary.skillsCount = skills.length;
    if (skills.length){
      const profSkill = { ...(chr.profSkill || {}) };
      const known = [...primaryProfessions(), ...SECONDARY_PROFS];
      let unmatchedSkills = 0;
      skills.forEach(skill => {
        const name = clean(skill && skill.name).toLowerCase();
        const match = known.find(p => p.name.toLowerCase() === name);
        if (match && Number.isFinite(Number(skill.rank))){
          profSkill[match.id] = clampSkill(skill.rank);
          summary.profCount += 1;
        } else if (name){
          unmatchedSkills += 1;
        }
      });
      if (summary.profCount > 0) patch.profSkill = profSkill;
      if (skills.length && summary.profCount === 0){
        summary.skillWarning = `The game sent ${skills.length} skill line${skills.length === 1 ? "" : "s"} but none matched the known professions.`;
      }
      void unmatchedSkills;
    }

    const pulledNodes = Array.isArray(snap.talentNodes) ? snap.talentNodes : [];
    const pulledTabs = Array.isArray(snap.talentTabs) ? snap.talentTabs : [];
    const rawTalents = snap.talents && typeof snap.talents === "object" && !Array.isArray(snap.talents) ? snap.talents : null;
    const classTrees = classTreesFor(chr.cls);
    const setTalent = (nextTalents, tree, match, rankValue) => {
      if (!tree || !match) return;
      const rank = Math.min(Number(match.max) || 0, Math.max(0, Math.floor(Number(rankValue) || 0)));
      if (rank <= 0) return;
      nextTalents[tree.name] = nextTalents[tree.name] || {};
      nextTalents[tree.name][match.name] = rank;
    };
    const countTalents = talents => Object.values(talents).reduce((total, tree) => total + Object.values(tree).length, 0);

    if (pulledNodes.length){
      // WoW Forever's traits API returns a flat list of learned talents (name, rank, spell ID).
      // Find the owning tree in this character's class data; no tree names are hardcoded.
      const lookup = new Map();
      classTrees.forEach(tree => (tree.talents || []).forEach(tal => {
        const key = talentKey(tal.name);
        if (key && !lookup.has(key)) lookup.set(key, { tree, talent: tal });
      }));
      const nextTalents = {};
      const unmatched = [];
      pulledNodes.forEach(node => {
        const rank = Math.max(0, Math.floor(Number(node && node.rank) || 0));
        if (rank <= 0) return;
        const hit = lookup.get(talentKey(node && node.name));
        if (hit) setTalent(nextTalents, hit.tree, hit.talent, rank);
        else unmatched.push(String((node && node.name) || `spell ${(node && node.spellId) || "?"}`));
      });
      const reported = pulledNodes.filter(node => Number(node && node.rank) > 0).length;
      summary.talentCount = countTalents(nextTalents);
      if (summary.talentCount > 0){
        patch.talents = nextTalents;
        summary.talentNote = `, ${summary.talentCount} talent${summary.talentCount === 1 ? "" : "s"}`;
      }
      if (reported > 0 && summary.talentCount === 0){
        summary.talentWarning = `The game sent ${reported} talent${reported === 1 ? "" : "s"} but none matched the local ${classNameFor(chr.cls)} talent data.`;
      } else if (unmatched.length){
        summary.talentWarning = `${unmatched.length} talent${unmatched.length === 1 ? "" : "s"} not recognised: ${unmatched.slice(0, 5).join(", ")}${unmatched.length > 5 ? ", ..." : ""}.`;
      }
    } else if (pulledTabs.length || (rawTalents && Object.keys(rawTalents).length)){
      // Legacy fallback for older addon snapshots.
      const nextTalents = {};
      if (pulledTabs.length){
        pulledTabs.forEach((tab, idx) => {
          const tabIndex = Number(tab && tab.index);
          const tree = (Number.isFinite(tabIndex) ? classTrees[tabIndex - 1] : null) ||
            classTrees.find(t => t.name.toLowerCase() === clean(tab && tab.name).toLowerCase()) || classTrees[idx];
          if (!tree || !tab || !tab.talents || typeof tab.talents !== "object") return;
          Object.entries(tab.talents).forEach(([talentName, rankValue]) => {
            const wanted = talentKey(talentName);
            const match = (tree.talents || []).find(t => talentKey(t.name) === wanted);
            setTalent(nextTalents, tree, match, rankValue);
          });
        });
      } else if (rawTalents){
        Object.entries(rawTalents).forEach(([key, entries]) => {
          const tree = classTrees.find(t => t.name.toLowerCase() === clean(key).toLowerCase()) || classTrees[Number(key) - 1];
          if (!tree || !entries || typeof entries !== "object") return;
          Object.entries(entries).forEach(([talentName, rankValue]) => {
            const wanted = talentKey(talentName);
            const match = (tree.talents || []).find(t => talentKey(t.name) === wanted);
            setTalent(nextTalents, tree, match, rankValue);
          });
        });
      }
      summary.talentCount = countTalents(nextTalents);
      if (summary.talentCount > 0){
        patch.talents = nextTalents;
        summary.talentNote = `, ${summary.talentCount} talent${summary.talentCount === 1 ? "" : "s"}`;
      }
    }

    const items = Array.isArray(snap.items) ? snap.items : [];
    summary.itemStacks = items.length;
    const itemCounts = new Map();
    items.forEach(item => {
      const key = clean(item && item.name).toLowerCase().replace(/\s+/g, " ");
      const count = Number(item && item.count);
      if (key && Number.isFinite(count) && count > 0){
        itemCounts.set(key, (itemCounts.get(key) || 0) + count);
      }
    });
    if (chr.crafting && Array.isArray(chr.crafting.items) && chr.crafting.items.length && itemCounts.size){
      const owned = { ...(chr.crafting.owned || {}) };
      chr.crafting.items.forEach(item => {
        (item.materials || []).forEach(m => {
          const key = clean(m && m.name).toLowerCase().replace(/\s+/g, " ");
          if (key && itemCounts.has(key)) owned[key] = itemCounts.get(key);
        });
      });
      patch.crafting = { ...chr.crafting, owned };
    }

    summary.savedAt = Number(snap.savedAt) || null;
    patch.game = {
      pulledAt: new Date().toISOString(),
      savedAt: summary.savedAt,
      file: meta.file || "",
      name: snap.name || chr.name || "",
      realm: snap.realm || "",
      level: Number.isFinite(level) ? level : null,
      money: summary.currency ? summary.goldCopper : null,
      items,
      skills,
      talents: patch.talents || chr.talents || {},
      talentTabs: pulledTabs,
      talentNodes: pulledNodes
    };

    return { patch, summary };
  }

  async function pullOne(invoke, chr){
    const raw = await invoke("pull_game_snapshot", {
      name: (chr && chr.name) || "",
      realm: (chr && chr.armory && chr.armory.realm) || null
    });
    const res = typeof raw === "string" ? JSON.parse(raw) : (raw || {});
    const snapshot = res.snapshot || {};
    const built = buildPatch(chr, snapshot, { file: res.file || "" });
    return { ...built, snapshot, file: res.file || "" };
  }

  async function pullAll(invoke, characters, onProgress){
    const list = (characters || []).filter(c => c && c.id && clean(c.name));
    const results = [];
    for (let index = 0; index < list.length; index += 1){
      const chr = list[index];
      if (typeof onProgress === "function") onProgress({ index, total: list.length, character: chr });
      try {
        const result = await pullOne(invoke, chr);
        results.push({ ok: true, chr, ...result });
      } catch (err){
        results.push({ ok: false, chr, error: (err && err.message) || String(err) });
      }
    }
    return results;
  }

  window.GamePull = { currencyFromSnapshot, fromCopper, toCopper, buildPatch, pullOne, pullAll };
})();
