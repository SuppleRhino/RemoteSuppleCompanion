local ADDON_NAME = "SuppleCompanionBridge"
local DB_VERSION = 4

local PROFESSION_NAMES = {
  [129] = "First Aid", [164] = "Blacksmithing", [165] = "Leatherworking",
  [171] = "Alchemy", [182] = "Herbalism", [185] = "Cooking",
  [186] = "Mining", [197] = "Tailoring", [202] = "Engineering",
  [333] = "Enchanting", [356] = "Fishing", [393] = "Skinning",
}

local function clean_text(value)
  if type(value) ~= "string" then return "" end
  return value:match("^%s*(.-)%s*$") or ""
end
local update_token = 0
local frame = CreateFrame("Frame")

local function item_info(id)
  local name
  local quality = 0
  if C_Item and C_Item.GetItemNameByID then
    local ok, value = pcall(C_Item.GetItemNameByID, id)
    if ok and type(value) == "string" and value ~= "" then name = value end
  end
  if not name and GetItemInfo then
    local ok, value = pcall(GetItemInfo, id)
    if ok and type(value) == "string" and value ~= "" then name = value end
  end
  if C_Item and C_Item.GetItemQualityByID then
    local ok, value = pcall(C_Item.GetItemQualityByID, id)
    if ok and type(value) == "number" then quality = value end
  end
  if quality == 0 and GetItemInfo then
    local ok, value = pcall(function() return select(3, GetItemInfo(id)) end)
    if ok and type(value) == "number" then quality = value end
  end
  return name or ("Item #" .. tostring(id)), quality
end

local function container_num_slots(bag)
  local fn = (C_Container and C_Container.GetContainerNumSlots) or GetContainerNumSlots
  if not fn then return 0 end
  local ok, value = pcall(fn, bag)
  return ok and tonumber(value) or 0
end

local function container_item_id(bag, slot)
  local fn = (C_Container and C_Container.GetContainerItemID) or GetContainerItemID
  if fn then
    local ok, value = pcall(fn, bag, slot)
    if ok and type(value) == "number" then return value end
  end
  local link_fn = (C_Container and C_Container.GetContainerItemLink) or GetContainerItemLink
  if link_fn then
    local ok, link = pcall(link_fn, bag, slot)
    if ok and type(link) == "string" then
      local id = link:match("item:(%d+)")
      if id then return tonumber(id) end
    end
  end
  return nil
end

local function container_stack_count(bag, slot)
  local fn = C_Container and C_Container.GetContainerItemInfo
  if fn then
    local ok, info = pcall(fn, bag, slot)
    if ok and type(info) == "table" and type(info.stackCount) == "number" then
      return info.stackCount
    end
  end
  if GetContainerItemInfo then
    local ok, _, count = pcall(GetContainerItemInfo, bag, slot)
    if ok and type(count) == "number" then return count end
  end
  return 1
end

local function collect_items()
  local counts = {}
  local function scan_bag(bag)
    local slots = container_num_slots(bag)
    for slot = 1, slots do
      local id = container_item_id(bag, slot)
      if id then
        local count = container_stack_count(bag, slot)
        if count and count > 0 then
          counts[id] = (counts[id] or 0) + count
        end
      end
    end
  end

  local bag_slots = tonumber(NUM_BAG_SLOTS) or 4
  for bag = 0, bag_slots do scan_bag(bag) end
  scan_bag(-1)
  local bank_slots = tonumber(NUM_BANKBAGSLOTS) or bag_slots
  for bag = 5, bag_slots + bank_slots do scan_bag(bag) end

  local items = {}
  for id, count in pairs(counts) do
    if count > 0 then
      local name, quality = item_info(id)
      items[#items + 1] = { id = id, name = name, count = count, quality = quality }
    end
  end
  table.sort(items, function(a, b)
    if a.name == b.name then return a.id < b.id end
    return a.name < b.name
  end)
  return items
end

local function collect_equipped()
  local equipped = {}
  if not GetInventoryItemID then return equipped end
  for slot = 1, 19 do
    local ok, id = pcall(GetInventoryItemID, "player", slot)
    if ok and type(id) == "number" then
      local name, quality = item_info(id)
      equipped[#equipped + 1] = { id = id, name = name, quality = quality }
    end
  end
  return equipped
end

local function collect_skills()
  local by_name = {}
  local function add(name, rank, max_rank, skill_line)
    name = clean_text(name)
    rank = tonumber(rank) or 0
    max_rank = tonumber(max_rank) or 0
    if name == "" or rank <= 0 then return end
    local canonical = PROFESSION_NAMES[tonumber(skill_line)]
    if canonical then name = canonical end
    local key = name:lower()
    local existing = by_name[key]
    if not existing then
      by_name[key] = { name = name, rank = math.floor(rank), maxRank = math.floor(math.max(0, max_rank)), skillLine = tonumber(skill_line) or 0 }
    else
      existing.rank = math.max(existing.rank, math.floor(rank))
      existing.maxRank = math.max(existing.maxRank, math.floor(math.max(0, max_rank)))
      if existing.skillLine == 0 and tonumber(skill_line) then existing.skillLine = tonumber(skill_line) end
    end
  end

  if type(ExpandSkillHeader) == "function" then pcall(ExpandSkillHeader, 0) end
  if type(GetNumSkillLines) == "function" and type(GetSkillLineInfo) == "function" then
    local ok, count = pcall(GetNumSkillLines)
    if ok and type(count) == "number" then
      for i = 1, count do
        local row_ok, name, header, _, rank, _, _, max_rank = pcall(GetSkillLineInfo, i)
        if row_ok and not header then add(name, rank, max_rank) end
      end
    end
  end

  -- Forever does not always fill the skill-line list for professions.
  -- GetProfessions/GetProfessionInfo still carries the real rank for each profession.
  if type(GetProfessions) == "function" and type(GetProfessionInfo) == "function" then
    local ok_p, a, b, c, d, e, f = pcall(GetProfessions)
    if ok_p then
      local function add_index(index)
        if not index then return end
        local ok_i, name, _, rank, max_rank, _, _, skill_line = pcall(GetProfessionInfo, index)
        if ok_i then add(name, rank, max_rank, skill_line) end
      end
      if type(a) == "table" then
        for _, index in pairs(a) do add_index(index) end
      else
        -- Iterate all six slots; ipairs would stop at the first nil (for example no Archaeology).
        local indexes = { a, b, c, d, e, f }
        for slot = 1, 6 do add_index(indexes[slot]) end
      end
    end
  end

  if type(GetTradeSkillLine) == "function" then
    local ok, name, rank, max_rank = pcall(GetTradeSkillLine)
    if ok then add(name, rank, max_rank) end
  end

  local skills = {}
  for _, item in pairs(by_name) do skills[#skills + 1] = item end
  table.sort(skills, function(left, right) return left.name < right.name end)
  return skills
end

local function spell_name(spell_id)
  if not spell_id then return nil end
  if C_Spell and type(C_Spell.GetSpellInfo) == "function" then
    local ok, info = pcall(C_Spell.GetSpellInfo, spell_id)
    if ok then
      if type(info) == "table" and type(info.name) == "string" and info.name ~= "" then return info.name end
      if type(info) == "string" and info ~= "" then return info end
    end
  end
  if type(GetSpellInfo) == "function" then
    local ok, name = pcall(GetSpellInfo, spell_id)
    if ok and type(name) == "string" and name ~= "" then return name end
  end
  return nil
end

-- Classic talent calls are nil on Forever. Class talents live in the 12.x traits API:
-- node ranks plus the active entry's spell definition give the talent name and rank.
local function collect_trait_talents()
  local result = {}
  if not (C_ClassTalents and C_ClassTalents.GetActiveConfigID and C_Traits and C_Traits.GetConfigInfo and C_Traits.GetTreeNodes and C_Traits.GetNodeInfo) then
    return result
  end
  local ok_config, config_id = pcall(C_ClassTalents.GetActiveConfigID)
  if not ok_config or not config_id then return result end
  local ok_info, config = pcall(C_Traits.GetConfigInfo, config_id)
  if not ok_info or type(config) ~= "table" or type(config.treeIDs) ~= "table" then return result end

  local seen = {}
  for _, tree_id in ipairs(config.treeIDs) do
    local ok_nodes, node_ids = pcall(C_Traits.GetTreeNodes, tree_id)
    if ok_nodes and type(node_ids) == "table" then
      for _, node_id in ipairs(node_ids) do
        local ok_node, node = pcall(C_Traits.GetNodeInfo, config_id, node_id)
        if ok_node and type(node) == "table" then
          local rank = tonumber(node.currentRank) or tonumber(node.ranksPurchased) or tonumber(node.activeEntry and node.activeEntry.rank) or 0
          rank = math.floor(rank)
          if rank > 0 then
            local entry_id = (node.activeEntry and node.activeEntry.entryID) or (node.entryIDs and node.entryIDs[1])
            local name, spell_id
            if entry_id and C_Traits.GetEntryInfo and C_Traits.GetDefinitionInfo then
              local ok_entry, entry = pcall(C_Traits.GetEntryInfo, config_id, entry_id)
              local def_id = ok_entry and type(entry) == "table" and tonumber(entry.definitionID) or nil
              if def_id then
                local ok_def, def = pcall(C_Traits.GetDefinitionInfo, def_id)
                if ok_def and type(def) == "table" then
                  spell_id = tonumber(def.spellID or def.overrideSpellID or def.spellId)
                  name = clean_text(def.name)
                end
              end
            end
            if (not name or name == "") and spell_id then name = clean_text(spell_name(spell_id)) end
            if name and name ~= "" then
              local key = name:lower()
              local existing = seen[key]
              if not existing or rank > existing.rank then
                seen[key] = {
                  name = name,
                  rank = rank,
                  maxRank = math.max(rank, math.floor(tonumber(node.maxRanks) or 0)),
                  spellId = spell_id or 0,
                  nodeId = tonumber(node_id) or 0
                }
              end
            end
          end
        end
      end
    end
  end
  for _, item in pairs(seen) do result[#result + 1] = item end
  table.sort(result, function(left, right) return left.name < right.name end)
  return result
end

local function collect_talents()
  local talents = {}
  local tabs = {}
  if not GetNumTalentTabs or not GetNumTalents or not GetTalentInfo then
    return talents, tabs
  end
  local group = (GetActiveTalentGroup and GetActiveTalentGroup()) or nil
  local ok_tabs, tab_count = pcall(GetNumTalentTabs)
  tab_count = ok_tabs and tonumber(tab_count) or 0
  for tab = 1, tab_count do
    local tab_name = ""
    if GetTalentTabInfo then
      local ok_name, name = pcall(GetTalentTabInfo, tab, group)
      if not ok_name or type(name) ~= "string" then
        ok_name, name = pcall(GetTalentTabInfo, tab)
      end
      if ok_name and type(name) == "string" then tab_name = name end
    end
    local ok_num, num = pcall(GetNumTalents, tab, group)
    if not ok_num or not tonumber(num) then
      ok_num, num = pcall(GetNumTalents, tab)
    end
    num = ok_num and tonumber(num) or 0
    local entries = {}
    local points = 0
    for index = 1, num do
      local ok_t, a, b, c, d, e = pcall(GetTalentInfo, tab, index, group)
      if not ok_t then
        ok_t, a, b, c, d, e = pcall(GetTalentInfo, tab, index)
      end
      if ok_t then
        local talent_name = type(a) == "string" and a or (type(b) == "string" and b or nil)
        local rank = tonumber(e) or tonumber(d) or tonumber(c)
        if talent_name and rank and rank > 0 then
          rank = math.floor(rank)
          entries[talent_name] = rank
          points = points + rank
        end
      end
    end
    tabs[#tabs + 1] = { index = tab, name = tab_name, points = points, talents = entries }
    talents[tab_name ~= "" and tab_name or tostring(tab)] = entries
  end
  return talents, tabs
end

local function ensure_db()
  if type(SuppleCompanionBridgeDB) ~= "table" then
    SuppleCompanionBridgeDB = {}
  end
  if type(SuppleCompanionBridgeDB.characters) ~= "table" then
    SuppleCompanionBridgeDB.characters = {}
  end
  SuppleCompanionBridgeDB.version = DB_VERSION
  return SuppleCompanionBridgeDB
end

-- WoW Forever characters have a first name and surname. UnitName() can return
-- only the first name, so read the full identity the same way AceDB does.
local function player_identity()
  local first, surname, full
  if type(UnitNameUnmodified) == "function" then
    local ok, n, s = pcall(UnitNameUnmodified, "player")
    if ok and type(n) == "string" and n ~= "" then first, surname = n, s end
  end
  if not first and type(UnitFullName) == "function" then
    local ok, n, s = pcall(UnitFullName, "player")
    if ok and type(n) == "string" and n ~= "" then
      if type(s) == "string" and s ~= "" then first, surname = n, s else full = n end
    end
  end
  if not first and not full and type(UnitName) == "function" then
    local ok, n = pcall(UnitName, "player")
    if ok and type(n) == "string" and n ~= "" then full = n end
  end
  local name = full
  if not name then
    name = tostring(first or "")
    surname = type(surname) == "string" and surname:match("^%s*(.-)%s*$") or ""
    if surname ~= "" and name:sub(-#surname - 1) ~= " " .. surname then
      name = name .. " " .. surname
    end
  end
  name = name:match("^%s*(.-)%s*$") or ""
  if name == "" then return nil end
  return name, name:match("^(%S+)") or name
end

-- GetMoney can be unavailable or not ready during login. Return nil in that
-- case so the snapshot never writes a fake 0; the companion keeps its last gold.
local function read_money()
  if type(GetMoney) == "function" then
    local ok, value = pcall(GetMoney)
    if ok and type(value) == "number" and value >= 0 then
      return math.floor(value)
    end
  end
  return nil
end

local function update_snapshot()
  local db = ensure_db()
  local name, first_name = player_identity()
  if not name then return end
  local realm = (GetRealmName and GetRealmName()) or (GetNormalizedRealmName and GetNormalizedRealmName()) or "Unknown"
  local localized_class, class_token = UnitClass("player")
  local localized_race, race_token = UnitRace("player")
  local key = tostring(realm) .. " - " .. tostring(name)
  local previous = db.characters[key]
  local money = read_money()
  if money == nil and type(previous) == "table" and type(previous.money) == "number" then
    money = previous.money
  end
  local talents, talent_tabs = collect_talents()
  local talent_nodes = collect_trait_talents()
  local snapshot = {
    name = name,
    firstName = first_name,
    realm = realm,
    level = tonumber(UnitLevel("player")) or 0,
    class = localized_class or "",
    classToken = class_token or "",
    race = localized_race or "",
    raceToken = race_token or "",
    savedAt = time(),
    items = collect_items(),
    equipped = collect_equipped(),
    skills = collect_skills(),
    talents = talents,
    talentTabs = talent_tabs,
    talentNodes = talent_nodes
  }
  if money ~= nil then
    snapshot.money = money
  end
  db.characters[key] = snapshot
  if C_AddOns and type(C_AddOns.SaveAddOnData) == "function" then
    pcall(C_AddOns.SaveAddOnData, ADDON_NAME)
  end
end

-- Every event restarts the short timer (debounce) instead of being dropped while
-- an update is already pending, so the last event (for example entering the
-- world after the loading screen) always produces a fresh snapshot.
local function schedule_update(delay)
  update_token = update_token + 1
  local token = update_token
  local function run()
    if token ~= update_token then return end
    local ok, err = pcall(update_snapshot)
    if not ok and type(SuppleCompanionBridgeDB) == "table" then
      SuppleCompanionBridgeDB.lastError = tostring(err)
    end
  end
  if C_Timer and type(C_Timer.After) == "function" then
    C_Timer.After(delay or 1, run)
  else
    run()
  end
end

local button_frame = nil

local function reload_ui()
  if type(C_UI) == "table" and type(C_UI.Reload) == "function" then
    local ok = pcall(C_UI.Reload)
    if ok then return true end
  end
  if type(ReloadUI) == "function" then
    local ok = pcall(ReloadUI)
    if ok then return true end
  end
  return false
end

local function save_button_position(frame)
  local point, _, relative_point, x, y = frame:GetPoint(1)
  if type(point) == "string" and type(relative_point) == "string" then
    local db = ensure_db()
    db.button = {
      point = point,
      relativePoint = relative_point,
      x = tonumber(x) or 24,
      y = tonumber(y) or -140
    }
  end
end

-- Small draggable button: captures the current character snapshot (gold, skills,
-- talents, items), saves it immediately, and reloads the UI so WoW writes
-- SavedVariables. Its position is remembered in SuppleCompanionBridgeDB.button.
local function ensure_button()
  if button_frame then return end
  local parent_type = type(UIParent)
  if parent_type ~= "table" and parent_type ~= "userdata" then return end
  local ok, frame = pcall(CreateFrame, "Button", "SuppleCompanionBridgeSaveButton", UIParent, "UIPanelButtonTemplate")
  if not ok or not frame then return end
  if type(frame.SetMovable) ~= "function" or type(frame.SetScript) ~= "function" or type(frame.SetPoint) ~= "function" then
    return
  end

  local db = ensure_db()
  local pos = type(db.button) == "table" and db.button or nil
  local point = (pos and type(pos.point) == "string" and pos.point ~= "") and pos.point or "TOPLEFT"
  local relative_point = (pos and type(pos.relativePoint) == "string" and pos.relativePoint ~= "") and pos.relativePoint or "TOPLEFT"
  local x = (pos and type(pos.x) == "number") and pos.x or 24
  local y = (pos and type(pos.y) == "number") and pos.y or -140

  frame:SetSize(116, 24)
  frame:SetMovable(true)
  if type(frame.EnableMouse) == "function" then frame:EnableMouse(true) end
  if type(frame.SetClampedToScreen) == "function" then frame:SetClampedToScreen(true) end
  if type(frame.SetFrameStrata) == "function" then frame:SetFrameStrata("MEDIUM") end
  if type(frame.RegisterForDrag) == "function" then frame:RegisterForDrag("LeftButton") end
  if type(frame.SetText) == "function" then frame:SetText("Save & Reload") end
  if type(frame.ClearAllPoints) == "function" then frame:ClearAllPoints() end
  frame:SetPoint(point, UIParent, relative_point, x, y)

  frame:SetScript("OnDragStart", function(self)
    if type(self.StartMoving) == "function" then self:StartMoving() end
  end)
  frame:SetScript("OnDragStop", function(self)
    if type(self.StopMovingOrSizing) == "function" then self:StopMovingOrSizing() end
    pcall(save_button_position, self)
  end)
  frame:SetScript("OnClick", function()
    local saved, err = pcall(function()
      update_snapshot()
      if C_AddOns and type(C_AddOns.SaveAddOnData) == "function" then
        pcall(C_AddOns.SaveAddOnData, ADDON_NAME)
      end
    end)
    if not saved then
      if type(print) == "function" then
        print("Supple Companion Bridge: could not save the snapshot: " .. tostring(err))
      end
      return
    end
    if not reload_ui() and type(print) == "function" then
      print("Supple Companion Bridge: snapshot saved. Use /reload or log out to write SavedVariables.")
    end
  end)
  if type(frame.Show) == "function" then frame:Show() end
  button_frame = frame
end

local events = {
  "ADDON_LOADED",
  "PLAYER_LOGIN",
  "PLAYER_ENTERING_WORLD",
  "PLAYER_LOGOUT",
  "PLAYER_MONEY",
  "BAG_UPDATE_DELAYED",
  "PLAYERBANKSLOTS_CHANGED",
  "BANKFRAME_OPENED",
  "PLAYER_EQUIPMENT_CHANGED",
  "SKILL_LINES_CHANGED",
  "PLAYER_LEVEL_CHANGED"
}
for _, event_name in ipairs(events) do
  pcall(function() frame:RegisterEvent(event_name) end)
end

frame:SetScript("OnEvent", function(_, event, arg1)
  if event == "ADDON_LOADED" then
    if arg1 == ADDON_NAME then
      ensure_db()
      pcall(ensure_button)
      schedule_update(1)
    end
  elseif event == "PLAYER_LOGIN" then
    schedule_update(1)
  elseif event == "PLAYER_ENTERING_WORLD" then
    -- Money and skills can still be settling during the loading screen; refresh once in world.
    pcall(ensure_button)
    schedule_update(2)
  elseif event == "PLAYER_LOGOUT" then
    update_token = update_token + 1
    pcall(update_snapshot)
  else
    schedule_update(1)
  end
end)
