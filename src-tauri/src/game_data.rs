use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

const ADDON_DB: &str = "SuppleCompanionBridgeDB";
const SAVED_FILE: &str = "SuppleCompanionBridge.lua";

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

fn candidate_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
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

fn saved_variable_files() -> Vec<PathBuf> {
    let mut files = Vec::new();
    for root in candidate_roots() {
        let account = root.join("WTF").join("Account");
        let direct = account.join("SavedVariables").join(SAVED_FILE);
        if direct.is_file() {
            files.push(direct);
        }
        let Ok(entries) = fs::read_dir(&account) else { continue };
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
    }
    files
}

fn matching_snapshot<'a>(characters: &'a Value, name: &str, realm: Option<&str>) -> Option<&'a Value> {
    let wanted_name = name.trim().to_lowercase();
    let mut best: Option<&Value> = None;
    let mut best_ts = -1.0;
    let mut consider = |snap: &'a Value| {
        let Some(snap_name) = snap.get("name").and_then(Value::as_str) else {
            return;
        };
        if snap_name.trim().to_lowercase() != wanted_name {
            return;
        }
        if let Some(wanted_realm) = realm {
            if let Some(snap_realm) = snap.get("realm").and_then(Value::as_str) {
                let wanted = wanted_realm.trim().to_lowercase();
                let got = snap_realm.trim().to_lowercase();
                if !wanted.is_empty() && !got.is_empty() && wanted != got {
                    return;
                }
            }
        }
        let ts = snap
            .get("savedAt")
            .and_then(Value::as_f64)
            .or_else(|| snap.get("savedAt").and_then(Value::as_i64).map(|v| v as f64))
            .unwrap_or(0.0);
        if best.is_none() || ts >= best_ts {
            best = Some(snap);
            best_ts = ts;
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
    best
}

pub fn pull_game_snapshot(name: &str, realm: Option<&str>) -> Result<String, String> {
    let files = saved_variable_files();
    if files.is_empty() {
        return Err("No SuppleCompanionBridge game data was found. Install and enable the addon in WoW Forever, then run /reload or log out in game and try again.".to_string());
    }
    let mut last_error = String::new();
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
        if let Some(snapshot) = matching_snapshot(characters, name, realm) {
            return Ok(json!({
                "file": file.to_string_lossy(),
                "snapshot": snapshot
            })
            .to_string());
        }
    }
    if last_error.is_empty() {
        Err(format!(
            "The game data file was found, but there is no saved snapshot for {name}. Log in to that character, run /reload or log out in WoW, then pull again."
        ))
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
    fn escapes_strings() {
        let doc = parse_lua_document("Test = { [\"key\"] = \"line\\nquote\\\"\" }").unwrap();
        assert_eq!(doc["Test"]["key"], "line\nquote\"");
    }
}
