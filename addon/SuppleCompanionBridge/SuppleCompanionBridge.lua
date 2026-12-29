local ADDON_NAME = "SuppleCompanionBridge"
local DB_VERSION = 1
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

local function update_snapshot()
  local db = ensure_db()
  local name = UnitName("player")
  if not name then return end
  local realm = (GetRealmName and GetRealmName()) or (GetNormalizedRealmName and GetNormalizedRealmName()) or "Unknown"
  local localized_class, class_token = UnitClass("player")
  local localized_race, race_token = UnitRace("player")
  local money = 0
  if GetMoney then
    local ok, value = pcall(GetMoney)
    if ok and type(value) == "number" then money = value end
  end
  local snapshot = {
    name = name,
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
    skills = collect_skills()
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
