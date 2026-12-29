local ADDON_NAME = "SuppleCompanionBridge"
local DB_VERSION = 2
local pending = false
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
  local skills = {}
  if not GetNumSkillLines or not GetSkillLineInfo then return skills end
  local ok, count = pcall(GetNumSkillLines)
  if not ok or type(count) ~= "number" then return skills end
  for i = 1, count do
    local row_ok, name, header, _, rank, max_rank = pcall(GetSkillLineInfo, i)
    if row_ok and type(name) == "string" and not header and type(rank) == "number" and rank > 0 then
      skills[#skills + 1] = { name = name, rank = rank, maxRank = tonumber(max_rank) or 0 }
    end
  end
  return skills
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

local function update_snapshot()
  local db = ensure_db()
  local name, first_name = player_identity()
  if not name then return end
  local realm = (GetRealmName and GetRealmName()) or (GetNormalizedRealmName and GetNormalizedRealmName()) or "Unknown"
  local localized_class, class_token = UnitClass("player")
  local localized_race, race_token = UnitRace("player")
  local money = 0
  if GetMoney then
    local ok, value = pcall(GetMoney)
    if ok and type(value) == "number" then money = value end
  end
  local talents, talent_tabs = collect_talents()
  local snapshot = {
    name = name,
    firstName = first_name,
    realm = realm,
    level = tonumber(UnitLevel("player")) or 0,
    class = localized_class or "",
    classToken = class_token or "",
    race = localized_race or "",
    raceToken = race_token or "",
    money = money,
    savedAt = time(),
    items = collect_items(),
    equipped = collect_equipped(),
    skills = collect_skills(),
    talents = talents,
    talentTabs = talent_tabs
  }
  local key = tostring(realm) .. " - " .. tostring(name)
  db.characters[key] = snapshot
  if C_AddOns and type(C_AddOns.SaveAddOnData) == "function" then
    pcall(C_AddOns.SaveAddOnData, ADDON_NAME)
  end
end

local function schedule_update()
  if pending then return end
  pending = true
  local function run()
    pending = false
    local ok, err = pcall(update_snapshot)
    if not ok and type(SuppleCompanionBridgeDB) == "table" then
      SuppleCompanionBridgeDB.lastError = tostring(err)
    end
  end
  if C_Timer and type(C_Timer.After) == "function" then
    C_Timer.After(1, run)
  else
    run()
  end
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
      schedule_update()
    end
  elseif event == "PLAYER_LOGOUT" then
    pcall(update_snapshot)
  else
    schedule_update()
  end
end)
