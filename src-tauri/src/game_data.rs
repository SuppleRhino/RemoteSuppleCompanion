use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

const ADDON_DB: &str = "SuppleCompanionBridgeDB";
const SAVED_FILE: &str = "SuppleCompanionBridge.lua";
const ADDON_DIR: &str = "SuppleCompanionBridge";
const ADDON_TOC: &str = include_str!("../../addon/SuppleCompanionBridge/SuppleCompanionBridge.toc");
const ADDON_LUA: &str = include_str!("../../addon/SuppleCompanionBridge/SuppleCompanionBridge.lua");

#[derive(Default, Serialize, Deserialize)]
struct GameConfig {
    #[serde(default)]
    path: String,
}

fn config_path(data_dir: &Path) -> PathBuf {
    data_dir.join("wow-config.json")
}

pub fn load_saved_path(data_dir: &Path) -> Option<String> {
    let text = fs::read_to_string(config_path(data_dir)).ok()?;
    let cfg: GameConfig = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    let path = cfg.path.trim().to_string();
    if path.is_empty() { None } else { Some(path) }
}

fn write_saved_path(data_dir: &Path, path: &str) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("Could not create {}: {e}", data_dir.display()))?;
    let cfg = GameConfig { path: path.to_string() };
    let text = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;
    fs::write(config_path(data_dir), text)
        .map_err(|e| format!("Could not save game folder setting: {e}"))
}

#[derive(Debug, Clone)]
enum LuaKey {
    Str(String),
    Num(f64),
}

#[derive(Debug, Clone)]
enum LuaValue {
    Nil,
    Bool(bool),
    Num(f64),
    Str(String),
    Table(Vec<(LuaKey, LuaValue)>),
}

struct LuaParser<'a> {
    src: &'a [u8],
    pos: usize,
}

impl<'a> LuaParser<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src: src.as_bytes(),
            pos: 0,
        }
    }

    fn peek(&self) -> Option<u8> {
        self.src.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        loop {
            while let Some(b) = self.peek() {
                if b.is_ascii_whitespace() || b == 0xEF || b == 0xBB || b == 0xBF {
                    self.pos += 1;
                } else {
                    break;
                }
            }
            if self.src[self.pos..].starts_with(b"--") {
                self.pos += 2;
                if self.src[self.pos..].starts_with(b"[[") {
                    self.pos += 2;
                    while self.pos < self.src.len() && !self.src[self.pos..].starts_with(b"]]") {
                        self.pos += 1;
                    }
                    if self.pos < self.src.len() {
                        self.pos += 2;
                    }
                } else {
                    while self.pos < self.src.len() && self.src[self.pos] != b'\n' {
                        self.pos += 1;
                    }
                }
                continue;
            }
            break;
        }
    }

    fn expect(&mut self, ch: u8) -> Result<(), String> {
        self.skip_ws();
        if self.peek() == Some(ch) {
            self.pos += 1;
            Ok(())
        } else {
            Err(format!(
                "Expected '{}' at byte {}",
                ch as char,
                self.pos
            ))
        }
    }

    fn ident(&mut self) -> Option<String> {
        self.skip_ws();
        let start = self.pos;
        match self.peek() {
            Some(b) if b.is_ascii_alphabetic() || b == b'_' => self.pos += 1,
            _ => return None,
        }
        while let Some(b) = self.peek() {
            if b.is_ascii_alphanumeric() || b == b'_' {
                self.pos += 1;
            } else {
                break;
            }
        }
        Some(String::from_utf8_lossy(&self.src[start..self.pos]).into_owned())
    }

    fn string(&mut self) -> Result<String, String> {
        self.skip_ws();
        let quote = match self.peek() {
            Some(b'"') | Some(b'\'') => {
                let q = self.peek().unwrap();
                self.pos += 1;
                q
            }
            _ => return Err(format!("Expected string at byte {}", self.pos)),
        };
        let mut out: Vec<u8> = Vec::new();
        while let Some(b) = self.peek() {
            self.pos += 1;
            if b == quote {
                return Ok(String::from_utf8_lossy(&out).into_owned());
            }
            if b == b'\\' {
                let Some(esc) = self.peek() else { break };
                self.pos += 1;
                match esc {
                    b'n' => out.push(b'\n'),
                    b'r' => out.push(b'\r'),
                    b't' => out.push(b'\t'),
                    b'a' => out.push(0x07),
                    b'b' => out.push(0x08),
                    b'f' => out.push(0x0c),
                    b'v' => out.push(0x0b),
                    b'\\' => out.push(b'\\'),
                    b'"' => out.push(b'"'),
                    b'\'' => out.push(b'\''),
                    b'\n' => out.push(b'\n'),
                    b'x' => {
                        let mut val = 0u8;
                        for _ in 0..2 {
                            if let Some(h) = self.peek().and_then(|c| (c as char).to_digit(16)) {
                                val = val * 16 + h as u8;
                                self.pos += 1;
                            } else {
                                break;
                            }
                        }
                        out.push(val);
                    }
                    b'0'..=b'9' => {
                        let mut val = (esc - b'0') as u32;
                        for _ in 0..2 {
                            if let Some(d) = self.peek().filter(|c| c.is_ascii_digit()) {
                                val = val * 10 + (d - b'0') as u32;
                                self.pos += 1;
                            } else {
                                break;
                            }
                        }
                        out.push((val % 256) as u8);
                    }
                    other => out.push(other),
                }
            } else {
                out.push(b);
            }
        }
        Err(format!("Unterminated string at byte {}", self.pos))
    }

    fn number(&mut self) -> Result<f64, String> {
        self.skip_ws();
        let start = self.pos;
        if matches!(self.peek(), Some(b'-') | Some(b'+')) {
            self.pos += 1;
        }
        while let Some(b) = self.peek() {
            if b.is_ascii_digit() || b == b'.' || b == b'e' || b == b'E' {
                self.pos += 1;
                if (b == b'e' || b == b'E') && matches!(self.peek(), Some(b'-') | Some(b'+')) {
                    self.pos += 1;
                }
            } else {
                break;
            }
        }
        let text = String::from_utf8_lossy(&self.src[start..self.pos]);
        text.parse::<f64>()
            .map_err(|_| format!("Invalid number '{text}' at byte {start}"))
    }

    fn key(&mut self) -> Result<LuaKey, String> {
        self.skip_ws();
        match self.peek() {
            Some(b'[') => {
                self.pos += 1;
                self.skip_ws();
                let key = match self.peek() {
                    Some(b'"') | Some(b'\'') => LuaKey::Str(self.string()?),
                    _ => LuaKey::Num(self.number()?),
                };
                self.expect(b']')?;
                Ok(key)
            }
            _ => Ok(LuaKey::Str(self.ident().ok_or_else(|| "Expected key".to_string())?)),
        }
    }

    fn value(&mut self) -> Result<LuaValue, String> {
        self.skip_ws();
        match self.peek() {
            Some(b'{') => self.table(),
            Some(b'"') | Some(b'\'') => Ok(LuaValue::Str(self.string()?)),
            Some(b'-') | Some(b'+') | Some(b'0'..=b'9') | Some(b'.') => {
                Ok(LuaValue::Num(self.number()?))
            }
            Some(b) if b.is_ascii_alphabetic() || b == b'_' => {
                let ident = self.ident().unwrap_or_default();
                match ident.as_str() {
                    "true" => Ok(LuaValue::Bool(true)),
                    "false" => Ok(LuaValue::Bool(false)),
                    "nil" => Ok(LuaValue::Nil),
                    _ => Err(format!("Unknown value '{ident}' at byte {}", self.pos)),
                }
            }
            _ => Err(format!("Unexpected value at byte {}", self.pos)),
        }
    }

    fn table(&mut self) -> Result<LuaValue, String> {
        self.expect(b'{')?;
        let mut entries: Vec<(LuaKey, LuaValue)> = Vec::new();
        let mut next_array = 1.0;
        loop {
            self.skip_ws();
            if self.peek() == Some(b'}') {
                self.pos += 1;
                break;
            }
            if self.peek().is_none() {
                return Err("Unterminated table".to_string());
            }
            let key: LuaKey;
            if self.peek() == Some(b'[') {
                key = self.key()?;
                self.expect(b'=')?;
            } else if self.peek().map(|b| b.is_ascii_alphabetic() || b == b'_').unwrap_or(false) {
                let save = self.pos;
                let ident = self.ident().unwrap_or_default();
                self.skip_ws();
                if self.peek() == Some(b'=') {
                    self.pos += 1;
                    key = LuaKey::Str(ident);
                } else {
                    self.pos = save;
                    key = LuaKey::Num(next_array);
                    next_array += 1.0;
                }
            } else {
                key = LuaKey::Num(next_array);
                next_array += 1.0;
            }
            let val = self.value()?;
            entries.push((key, val));
            self.skip_ws();
            if matches!(self.peek(), Some(b',') | Some(b';')) {
                self.pos += 1;
            }
        }
        Ok(LuaValue::Table(entries))
    }

    fn document(&mut self) -> Result<Map<String, Value>, String> {
        let mut map = Map::new();
        loop {
            self.skip_ws();
            if self.peek().is_none() {
                break;
            }
            let name = self
                .ident()
                .ok_or_else(|| format!("Expected assignment at byte {}", self.pos))?;
            self.expect(b'=')?;
            let value = self.value()?;
            map.insert(name, to_json(&value));
            self.skip_ws();
            if matches!(self.peek(), Some(b',') | Some(b';')) {
                self.pos += 1;
            }
        }
        Ok(map)
    }
}

fn is_array_table(entries: &[(LuaKey, LuaValue)]) -> bool {
    if entries.is_empty() {
        return false;
    }
    let mut nums: Vec<i64> = Vec::new();
    for (key, _) in entries {
        let LuaKey::Num(n) = key else { return false };
        if n.fract() != 0.0 || *n < 1.0 {
            return false;
        }
        nums.push(*n as i64);
    }
    nums.sort_unstable();
    nums.iter().enumerate().all(|(i, n)| *n == (i as i64) + 1)
}

fn to_json(value: &LuaValue) -> Value {
    match value {
        LuaValue::Nil => Value::Null,
        LuaValue::Bool(b) => Value::Bool(*b),
        LuaValue::Num(n) => {
            if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
                json!(*n as i64)
            } else {
                json!(*n)
            }
        }
        LuaValue::Str(s) => Value::String(s.clone()),
        LuaValue::Table(entries) => {
            if is_array_table(entries) {
                let mut pairs: Vec<(i64, &LuaValue)> = entries
                    .iter()
                    .filter_map(|(k, v)| match k {
                        LuaKey::Num(n) => Some((*n as i64, v)),
                        _ => None,
                    })
                    .collect();
                pairs.sort_by_key(|(i, _)| *i);
                Value::Array(pairs.into_iter().map(|(_, v)| to_json(v)).collect())
            } else {
                let mut obj = Map::new();
                for (k, v) in entries {
                    let key = match k {
                        LuaKey::Str(s) => s.clone(),
                        LuaKey::Num(n) => {
                            if n.fract() == 0.0 {
                                format!("{}", *n as i64)
                            } else {
                                n.to_string()
                            }
                        }
                    };
                    obj.insert(key, to_json(v));
                }
                Value::Object(obj)
            }
        }
    }
}

fn parse_lua_document(text: &str) -> Result<Map<String, Value>, String> {
    LuaParser::new(text).document()
}

fn add_candidate_root(roots: &mut Vec<PathBuf>, root: PathBuf) {
    let forever = if root.ends_with("_forever_") {
        root
    } else {
        root.join("_forever_")
    };
    if forever.join("WTF").is_dir() && !roots.contains(&forever) {
        roots.push(forever);
    }
}

pub fn normalize_wow_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() {
        return Err("Choose the WoW Forever folder first.".to_string());
    }
    let p = PathBuf::from(trimmed);
    if !p.exists() {
        return Err(format!("That folder does not exist: {trimmed}"));
    }
    if p.is_file() {
        return Err("Choose the WoW Forever folder, not a file.".to_string());
    }
    if p.join("_forever_").is_dir() {
        let forever = p.join("_forever_");
        if forever.join("WTF").is_dir() || forever.join("Interface").is_dir() {
            return Ok(forever);
        }
    }
    let mut cur = p;
    for _ in 0..5 {
        if cur.join("WTF").is_dir() || cur.join("Interface").is_dir() {
            return Ok(cur);
        }
        match cur.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => cur = parent.to_path_buf(),
            _ => break,
        }
    }
    Err("That folder does not look like WoW Forever. Choose the _forever_ folder or the World of Warcraft folder that contains it.".to_string())
}

fn candidate_roots(saved: Option<&str>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(raw) = saved {
        if let Ok(norm) = normalize_wow_path(raw) {
            if !roots.contains(&norm) {
                roots.push(norm);
            }
        }
    }
    if let Ok(dir) = env::var("SUPPLE_WOW_DIR") {
        let p = PathBuf::from(dir);
        if p.join("WTF").is_dir() {
            if !roots.contains(&p) {
                roots.push(p);
            }
        } else {
            add_candidate_root(&mut roots, p);
        }
    }
    for var in ["ProgramFiles(x86)", "ProgramFiles", "ProgramW6432"] {
        if let Ok(base) = env::var(var) {
            add_candidate_root(&mut roots, PathBuf::from(base).join("World of Warcraft"));
        }
    }
    for drive in ["C", "D", "E", "F", "G", "H"] {
        let base = PathBuf::from(format!("{drive}:\\"));
        for sub in [
            "World of Warcraft",
            "Games\\World of Warcraft",
            "Blizzard\\World of Warcraft",
            "Program Files (x86)\\World of Warcraft",
            "Program Files\\World of Warcraft",
        ] {
            add_candidate_root(&mut roots, base.join(sub));
        }
    }
    roots
}

fn saved_variable_files_for_root(root: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let account = root.join("WTF").join("Account");
    let direct = account.join("SavedVariables").join(SAVED_FILE);
    if direct.is_file() {
        files.push(direct);
    }
    let Ok(entries) = fs::read_dir(&account) else { return files };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if path.file_name().and_then(|n| n.to_str()) == Some("SavedVariables") {
            continue;
        }
        let file = path.join("SavedVariables").join(SAVED_FILE);
        if file.is_file() {
            files.push(file);
        }
    }
    files
}

fn saved_variable_files(saved: Option<&str>) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for root in candidate_roots(saved) {
        for file in saved_variable_files_for_root(&root) {
            if !files.contains(&file) {
                files.push(file);
            }
        }
    }
    files
}

fn addon_installed(root: &Path) -> bool {
    root.join("Interface")
        .join("AddOns")
        .join(ADDON_DIR)
        .join("SuppleCompanionBridge.toc")
        .is_file()
}

fn setup_info(data_dir: &Path) -> Result<String, String> {
    let saved = load_saved_path(data_dir);
    let selected = saved.as_deref().and_then(|raw| normalize_wow_path(raw).ok());
    let effective = selected
        .clone()
        .or_else(|| candidate_roots(None).into_iter().next());
    let effective_path = effective
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let addon = effective.as_ref().map(|p| addon_installed(p)).unwrap_or(false);
    let saved_found = effective
        .as_ref()
        .map(|p| !saved_variable_files_for_root(p).is_empty())
        .unwrap_or(false);
    Ok(json!({
        "path": saved.unwrap_or_default(),
        "effectivePath": effective_path,
        "detected": selected.is_none() && !effective_path.is_empty(),
        "addonInstalled": addon,
        "savedVariablesFound": saved_found
    })
    .to_string())
}

pub fn game_setup_info(data_dir: &Path) -> Result<String, String> {
    setup_info(data_dir)
}

pub fn save_game_path(data_dir: &Path, raw: &str) -> Result<String, String> {
    let norm = normalize_wow_path(raw)?;
    let path = norm.to_string_lossy().into_owned();
    write_saved_path(data_dir, &path)?;
    setup_info(data_dir)
}

pub fn install_game_addon(data_dir: &Path) -> Result<String, String> {
    let saved = load_saved_path(data_dir);
    let root = saved
        .as_deref()
        .and_then(|raw| normalize_wow_path(raw).ok())
        .or_else(|| candidate_roots(None).into_iter().next())
        .ok_or_else(|| "No WoW Forever folder was found. Choose the WoW folder first, then install the addon.".to_string())?;
    let addon_dir = root.join("Interface").join("AddOns").join(ADDON_DIR);
    fs::create_dir_all(&addon_dir)
        .map_err(|e| format!("Could not create {}: {e}", addon_dir.display()))?;
    fs::write(addon_dir.join("SuppleCompanionBridge.toc"), ADDON_TOC)
        .map_err(|e| format!("Could not write the addon TOC file: {e}"))?;
    fs::write(addon_dir.join("SuppleCompanionBridge.lua"), ADDON_LUA)
        .map_err(|e| format!("Could not write the addon Lua file: {e}"))?;
    Ok(format!(
        "Installed addon to {}. Restart WoW Forever and enable Supple Companion Bridge at character select.",
        addon_dir.display()
    ))
}

#[cfg(windows)]
pub fn pick_folder() -> Result<Option<String>, String> {
    let picked = rfd::FileDialog::new()
        .set_title("Choose the WoW Forever folder")
        .pick_folder();
    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

#[cfg(not(windows))]
pub fn pick_folder() -> Result<Option<String>, String> {
    Err("The folder picker is only available in the Windows app.".to_string())
}

fn matching_snapshot<'a>(characters: &'a Value, name: &str, realm: Option<&str>) -> Option<&'a Value> {
    let wanted_name = name.trim().to_lowercase();
    if wanted_name.is_empty() {
        return None;
    }
    let wanted_realm = realm
        .map(|value| value.trim().to_lowercase())
        .filter(|value| !value.is_empty());
    let first_word = |value: &str| {
        value
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_string()
    };
    let wanted_first = first_word(&wanted_name);
    let mut best: Option<(&'a Value, u8, f64)> = None;
    let mut consider = |snap: &'a Value| {
        let Some(snap_name) = snap.get("name").and_then(Value::as_str) else {
            return;
        };
        let snap_name = snap_name.trim().to_lowercase();
        if snap_name.is_empty() {
            return;
        }
        // Older addon builds saved only the first name. Prefer an exact full-name
        // snapshot, but still accept a matching first name (including a full-name
        // snapshot for an older single-name character record).
        let name_rank = if snap_name == wanted_name {
            2
        } else if first_word(&snap_name) == wanted_first {
            1
        } else {
            return;
        };
        let realm_rank = match wanted_realm.as_deref() {
            Some(wanted) => {
                let got = snap
                    .get("realm")
                    .and_then(Value::as_str)
                    .map(|value| value.trim().to_lowercase())
                    .unwrap_or_default();
                if got.is_empty() {
                    1
                } else if got == wanted {
                    2
                } else {
                    0
                }
            }
            None => 0,
        };
        let ts = snap
            .get("savedAt")
            .and_then(Value::as_f64)
            .or_else(|| snap.get("savedAt").and_then(Value::as_i64).map(|v| v as f64))
            .unwrap_or(0.0);
        let score = name_rank * 3 + realm_rank;
        let replace = match best {
            None => true,
            Some((_, best_score, best_ts)) => {
                score > best_score || (score == best_score && ts >= best_ts)
            }
        };
        if replace {
            best = Some((snap, score, ts));
        }
    };
    if let Some(list) = characters.as_array() {
        for snap in list {
            consider(snap);
        }
    } else if let Some(obj) = characters.as_object() {
        for snap in obj.values() {
            consider(snap);
        }
    }
    best.map(|(snap, _, _)| snap)
}

fn snapshot_labels(characters: &Value) -> Vec<String> {
    let mut labels = Vec::new();
    let mut add = |snap: &Value| {
        let Some(name) = snap.get("name").and_then(Value::as_str) else {
            return;
        };
        let realm = snap
            .get("realm")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let label = if realm.is_empty() {
            name.trim().to_string()
        } else {
            format!("{} ({realm})", name.trim())
        };
        if !label.is_empty() && !labels.contains(&label) {
            labels.push(label);
        }
    };
    if let Some(list) = characters.as_array() {
        for snap in list {
            add(snap);
        }
    } else if let Some(obj) = characters.as_object() {
        for snap in obj.values() {
            add(snap);
        }
    }
    labels.sort();
    labels
}

pub fn pull_game_snapshot(name: &str, realm: Option<&str>, saved_path: Option<&str>) -> Result<String, String> {
    let files = saved_variable_files(saved_path);
    if files.is_empty() {
        return Err("No SuppleCompanionBridge game data was found. Choose your WoW Forever folder in Game Setup, install the addon, run /reload or log out in game, then try again.".to_string());
    }
    let mut last_error = String::new();
    let mut found_labels: Vec<String> = Vec::new();
    for file in files {
        let text = match fs::read_to_string(&file) {
            Ok(text) => text,
            Err(err) => {
                last_error = format!("Could not read {}: {err}", file.display());
                continue;
            }
        };
        let document = match parse_lua_document(&text) {
            Ok(doc) => doc,
            Err(err) => {
                last_error = format!("Could not parse {}: {err}", file.display());
                continue;
            }
        };
        let Some(db) = document.get(ADDON_DB) else {
            require_db_error(&file, &mut last_error);
            continue;
        };
        let Some(characters) = db.get("characters") else {
            require_db_error(&file, &mut last_error);
            continue;
        };
        last_error.clear();
        for label in snapshot_labels(characters) {
            if !found_labels.contains(&label) {
                found_labels.push(label);
            }
        }
        if let Some(snapshot) = matching_snapshot(characters, name, realm) {
            return Ok(json!({
                "file": file.to_string_lossy(),
                "snapshot": snapshot
            })
            .to_string());
        }
    }
    if last_error.is_empty() {
        if found_labels.is_empty() {
            Err(format!(
                "The game data file was found, but it has no saved character snapshots yet. Log in to {name}, enable Supple Companion Bridge at character select, run /reload or log out in WoW, then pull again."
            ))
        } else {
            found_labels.sort();
            Err(format!(
                "The game data file was found, but there is no saved snapshot for {name}. Snapshots in the file: {}. Check that the character name matches and that the addon is enabled for that character, then run /reload or log out in WoW and pull again.",
                found_labels.join(", ")
            ))
        }
    } else {
        Err(last_error)
    }
}

fn require_db_error(file: &Path, last_error: &mut String) {
    *last_error = format!(
        "{} is missing SuppleCompanionBridgeDB data. Run /reload or log out in WoW so the addon saves its data.",
        file.display()
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_saved_variables_table() {
        let lua = r#"-- SavedVariables
SuppleCompanionBridgeDB = {
	["version"] = 1,
	["characters"] = {
		["Realm - Tester"] = {
			["name"] = "Tester",
			["realm"] = "Realm",
			["level"] = 20,
			["savedAt"] = 1798520000,
			["items"] = {
				{ ["id"] = 2840, ["name"] = "Copper Bar", ["count"] = 12 },
				{ ["id"] = 2589, ["name"] = "Linen Cloth", ["count"] = 3 },
			},
			["skills"] = { { ["name"] = "Mining", ["rank"] = 75, ["maxRank"] = 150 } },
		},
	},
}
"#;
        let doc = parse_lua_document(lua).unwrap();
        let db = doc.get(ADDON_DB).unwrap();
        assert_eq!(db["version"], 1);
        let snap = matching_snapshot(&db["characters"], "tester", Some("Realm")).unwrap();
        assert_eq!(snap["name"], "Tester");
        assert_eq!(snap["items"][0]["name"], "Copper Bar");
        assert_eq!(snap["items"][0]["count"], 12);
        assert_eq!(snap["skills"][0]["rank"], 75);
    }

    #[test]
    fn parses_implicit_array_entries() {
        let doc = parse_lua_document("Test = { \"a\", \"b\", { 1, 2 } }").unwrap();
        assert_eq!(doc["Test"], json!(["a", "b", [1, 2]]));
    }

    #[test]
    fn rejects_unknown_snapshot_name() {
        let characters = json!({ "x": { "name": "Someone", "savedAt": 10 } });
        assert!(matching_snapshot(&characters, "Tester", None).is_none());
    }

    #[test]
    fn matches_by_name_when_realm_label_differs() {
        let characters = json!({
            "Rhino - Supple": { "name": "Supple", "realm": "Rhino", "savedAt": 10 }
        });
        let snap = matching_snapshot(&characters, "supple", Some("Normal")).unwrap();
        assert_eq!(snap["realm"], "Rhino");
    }

    #[test]
    fn matches_first_name_only_snapshot_to_full_character_name() {
        let characters = json!({
            "Rhino - Supple": { "name": "Supple", "realm": "Rhino", "savedAt": 10 }
        });
        let snap = matching_snapshot(&characters, "Supple Rhino", Some("Normal")).unwrap();
        assert_eq!(snap["name"], "Supple");
    }

    #[test]
    fn matches_full_name_snapshot_to_first_name_only_character() {
        let characters = json!({
            "Rhino - Supple Rhino": { "name": "Supple Rhino", "realm": "Rhino", "savedAt": 10 }
        });
        let snap = matching_snapshot(&characters, "Supple", Some("Rhino")).unwrap();
        assert_eq!(snap["name"], "Supple Rhino");
    }

    #[test]
    fn exact_full_name_beats_newer_first_name_only_snapshot() {
        let characters = json!({
            "normal-short": { "name": "Supple", "realm": "Normal", "savedAt": 99 },
            "other-full": { "name": "Supple Rhino", "realm": "Other", "savedAt": 10 }
        });
        let snap = matching_snapshot(&characters, "Supple Rhino", Some("Normal")).unwrap();
        assert_eq!(snap["name"], "Supple Rhino");
    }

    #[test]
    fn different_first_name_does_not_match() {
        let characters = json!({
            "Rhino - Rhino": { "name": "Rhino", "realm": "Rhino", "savedAt": 10 }
        });
        assert!(matching_snapshot(&characters, "Supple Rhino", Some("Rhino")).is_none());
    }

    #[test]
    fn prefers_exact_realm_then_latest_snapshot() {
        let characters = json!({
            "other": { "name": "Tester", "realm": "Other", "savedAt": 20, "level": 40 },
            "normal": { "name": "Tester", "realm": "Normal", "savedAt": 10, "level": 20 }
        });
        let exact = matching_snapshot(&characters, "Tester", Some("Normal")).unwrap();
        assert_eq!(exact["level"], 20);
        let fallback = matching_snapshot(&characters, "Tester", Some("PvP")).unwrap();
        assert_eq!(fallback["level"], 40);
        let latest = matching_snapshot(&characters, "Tester", None).unwrap();
        assert_eq!(latest["level"], 40);
    }

    #[test]
    fn lists_snapshot_labels_for_errors() {
        let characters = json!({
            "Rhino - Supple": { "name": "Supple", "realm": "Rhino" },
            "Other - Tester": { "name": "Tester", "realm": "" }
        });
        assert_eq!(
            snapshot_labels(&characters),
            vec!["Supple (Rhino)".to_string(), "Tester".to_string()]
        );
    }

    #[test]
    fn escapes_strings() {
        let doc = parse_lua_document("Test = { [\"key\"] = \"line\\nquote\\\"\" }").unwrap();
        assert_eq!(doc["Test"]["key"], "line\nquote\"");
    }
}
