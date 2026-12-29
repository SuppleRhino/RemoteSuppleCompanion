use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::{DateTime, Duration as ChronoDuration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Manager, State};

const TOMBSTONE_RETENTION_DAYS: i64 = 30;

#[derive(Default)]
pub struct RemoteState {
    pub lock: tokio::sync::Mutex<()>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteConfig {
    #[serde(default)]
    url: String,
    #[serde(default)]
    token: String,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CacheFile {
    #[serde(default)]
    revision: u64,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    pending: bool,
    #[serde(default)]
    last_synced_at: Option<String>,
    #[serde(default)]
    last_sync_error: Option<String>,
    #[serde(default)]
    document: Option<Value>,
    #[serde(default)]
    base_document: Option<Value>,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RemoteStore {
    #[serde(default)]
    revision: u64,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    document: Option<Value>,
}

enum PutFailure {
    Conflict(RemoteStore),
    Failed(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct MergeConflict {
    id: String,
    name: String,
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn app_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

fn cache_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app_dir(app)?.join("companion-data-cache.json"))
}

fn config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app_dir(app)?.join("remote-config.json"))
}

fn empty_document() -> Value {
    json!({
        "schema": 1,
        "characters": [],
        "tombstones": []
    })
}

fn normalize_document(value: Option<Value>) -> Result<Value, String> {
    let Some(value) = value else {
        return Ok(empty_document());
    };
    let Some(obj) = value.as_object() else {
        return Err("Data document is not a JSON object.".to_string());
    };
    let characters = match obj.get("characters") {
        Some(chars) if chars.is_array() => chars.clone(),
        _ => return Err("Data document does not contain a characters array.".to_string()),
    };
    let tombstones = match obj.get("tombstones") {
        Some(items) if items.is_array() => items.clone(),
        _ => json!([]),
    };
    let schema = obj.get("schema").and_then(Value::as_u64).unwrap_or(1);
    Ok(json!({
        "schema": schema,
        "characters": characters,
        "tombstones": tombstones
    }))
}

fn strip_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

fn read_cache(path: &Path) -> Result<CacheFile, String> {
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(strip_bom(&text))
            .map_err(|e| format!("Cache file {} is not valid JSON: {e}", path.display())),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(CacheFile::default()),
        Err(err) => Err(format!("Could not read {}: {err}", path.display())),
    }
}

fn write_cache_atomic(path: &Path, cache: &CacheFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
    }
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "Cache file path has no file name.".to_string())?;
    let temp_path = path.with_file_name(format!("{file_name}.tmp"));
    let bytes = serde_json::to_vec(cache).map_err(|e| e.to_string())?;
    let mut file = File::create(&temp_path)
        .map_err(|e| format!("Could not create {}: {e}", temp_path.display()))?;
    file.write_all(&bytes)
        .map_err(|e| format!("Could not write {}: {e}", temp_path.display()))?;
    file.sync_all()
        .map_err(|e| format!("Could not flush {}: {e}", temp_path.display()))?;
    drop(file);
    if let Err(err) = fs::rename(&temp_path, path) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Could not replace {}: {err}", path.display()));
    }
    Ok(())
}

fn load_remote_config(app: &tauri::AppHandle) -> Result<Option<RemoteConfig>, String> {
    let path = config_path(app)?;
    match fs::read_to_string(&path) {
        Ok(text) => {
            let cfg: RemoteConfig = serde_json::from_str(strip_bom(&text))
                .map_err(|e| format!("Host config {} is not valid JSON: {e}", path.display()))?;
            if cfg.url.trim().is_empty() || cfg.token.trim().is_empty() {
                Ok(None)
            } else {
                Ok(Some(cfg))
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("Could not read {}: {err}", path.display())),
    }
}

fn normalize_url(raw: &str) -> Result<String, String> {
    let url = raw.trim().trim_end_matches('/').to_string();
    if url.is_empty() {
        return Ok(url);
    }
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("Host URL must start with http:// or https://.".to_string());
    }
    Ok(url)
}

fn config_payload(config: Option<&RemoteConfig>) -> String {
    match config {
        Some(cfg) => json!({
            "configured": true,
            "url": cfg.url,
            "token": cfg.token
        }),
        None => json!({
            "configured": false,
            "url": "",
            "token": ""
        }),
    }
    .to_string()
}

fn response_payload(cache: CacheFile, configured: bool, ok: bool, message: &str) -> String {
    response_payload_with_conflicts(cache, configured, ok, message, &[])
}

fn response_payload_with_conflicts(
    cache: CacheFile,
    configured: bool,
    ok: bool,
    message: &str,
    conflicts: &[MergeConflict],
) -> String {
    let document = cache
        .document
        .clone()
        .map(|doc| normalize_document(Some(doc)).unwrap_or_else(|_| empty_document()))
        .unwrap_or_else(empty_document);
    let exists = cache.document.is_some() || cache.revision > 0 || cache.pending;
    json!({
        "exists": exists,
        "revision": cache.revision,
        "updatedAt": cache.updated_at,
        "document": document,
        "pending": cache.pending,
        "remote": true,
        "sync": {
            "configured": configured,
            "ok": ok,
            "message": message,
            "lastSyncedAt": cache.last_synced_at,
            "lastError": cache.last_sync_error,
            "conflicts": conflicts
        }
    })
    .to_string()
}

fn build_client(connect_ms: u64, total_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_millis(connect_ms))
        .timeout(Duration::from_secs(total_secs))
        .user_agent(format!("RemoteSuppleCompanion/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("Could not start the HTTP client: {e}"))
}

fn network_error(err: reqwest::Error) -> String {
    if err.is_connect() || err.is_timeout() {
        "Could not reach the host. Check the URL and that the host service is running.".to_string()
    } else {
        format!("Host request failed: {err}")
    }
}

async fn fetch_remote(client: &reqwest::Client, cfg: &RemoteConfig) -> Result<RemoteStore, String> {
    let resp = client
        .get(format!("{}/api/v1/store", cfg.url))
        .bearer_auth(&cfg.token)
        .send()
        .await
        .map_err(network_error)?;
    let status = resp.status();
    if status.as_u16() == 401 {
        return Err("The host rejected the token.".to_string());
    }
    if !status.is_success() {
        return Err(format!("Host returned HTTP {}.", status.as_u16()));
    }
    let store: RemoteStore = resp
        .json()
        .await
        .map_err(|e| format!("Host returned invalid data: {e}"))?;
    if let Some(doc) = store.document.clone() {
        normalize_document(Some(doc))?;
    }
    Ok(store)
}

async fn put_remote(
    client: &reqwest::Client,
    cfg: &RemoteConfig,
    base_revision: u64,
    document: &Value,
) -> Result<RemoteStore, PutFailure> {
    let body = json!({
        "baseRevision": base_revision,
        "document": document
    });
    let resp = client
        .put(format!("{}/api/v1/store", cfg.url))
        .bearer_auth(&cfg.token)
        .json(&body)
        .send()
        .await
        .map_err(|e| PutFailure::Failed(network_error(e)))?;
    let status = resp.status();
    if status.as_u16() == 401 {
        return Err(PutFailure::Failed("The host rejected the token.".to_string()));
    }
    if status.as_u16() == 409 {
        let value: Value = resp
            .json()
            .await
            .map_err(|e| PutFailure::Failed(format!("Host returned an invalid conflict response: {e}")))?;
        let current: RemoteStore = serde_json::from_value(
            value.get("current").cloned().unwrap_or(Value::Null),
        )
        .map_err(|e| PutFailure::Failed(format!("Host conflict data is invalid: {e}")))?;
        if let Some(doc) = current.document.clone() {
            normalize_document(Some(doc)).map_err(PutFailure::Failed)?;
        }
        return Err(PutFailure::Conflict(current));
    }
    if !status.is_success() {
        return Err(PutFailure::Failed(format!(
            "Host returned HTTP {}.",
            status.as_u16()
        )));
    }
    let saved: RemoteStore = resp
        .json()
        .await
        .map_err(|e| PutFailure::Failed(format!("Host returned invalid data: {e}")))?;
    Ok(saved)
}

async fn import_remote(
    client: &reqwest::Client,
    cfg: &RemoteConfig,
    base_revision: u64,
    document: &Value,
) -> Result<RemoteStore, PutFailure> {
    let body = json!({
        "baseRevision": base_revision,
        "data": document
    });
    let resp = client
        .post(format!("{}/api/v1/import", cfg.url))
        .bearer_auth(&cfg.token)
        .json(&body)
        .send()
        .await
        .map_err(|e| PutFailure::Failed(network_error(e)))?;
    let status = resp.status();
    if status.as_u16() == 401 {
        return Err(PutFailure::Failed("The host rejected the token.".to_string()));
    }
    if status.as_u16() == 409 {
        let value: Value = resp
            .json()
            .await
            .map_err(|e| PutFailure::Failed(format!("Host returned an invalid conflict response: {e}")))?;
        let current: RemoteStore = serde_json::from_value(
            value.get("current").cloned().unwrap_or(Value::Null),
        )
        .map_err(|e| PutFailure::Failed(format!("Host conflict data is invalid: {e}")))?;
        if let Some(doc) = current.document.clone() {
            normalize_document(Some(doc)).map_err(PutFailure::Failed)?;
        }
        return Err(PutFailure::Conflict(current));
    }
    if !status.is_success() {
        let message = resp
            .json::<Value>()
            .await
            .ok()
            .and_then(|value| value.get("message").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| format!("Host returned HTTP {}.", status.as_u16()));
        return Err(PutFailure::Failed(message));
    }
    let saved: RemoteStore = resp
        .json()
        .await
        .map_err(|e| PutFailure::Failed(format!("Host returned invalid data: {e}")))?;
    Ok(saved)
}

fn item_timestamp(value: &Value) -> String {
    value
        .get("updatedAt")
        .and_then(Value::as_str)
        .or_else(|| value.get("savedAt").and_then(Value::as_str))
        .unwrap_or("")
        .to_string()
}

fn should_replace(old_ts: &str, old_value: &Value, new_ts: &str, new_value: &Value) -> bool {
    if new_ts != old_ts {
        return new_ts > old_ts;
    }
    let new_text = serde_json::to_string(new_value).unwrap_or_default();
    let old_text = serde_json::to_string(old_value).unwrap_or_default();
    new_text > old_text
}

fn document_map(doc: &Value, field: &str) -> HashMap<String, Value> {
    let mut map = HashMap::new();
    if let Some(list) = doc.get(field).and_then(Value::as_array) {
        for item in list {
            if let Some(id) = item.get("id").and_then(Value::as_str) {
                map.insert(id.to_string(), item.clone());
            }
        }
    }
    map
}

fn prune_tombstones(tombstones: &mut Vec<Value>, now: DateTime<Utc>) {
    let retention = ChronoDuration::days(TOMBSTONE_RETENTION_DAYS);
    tombstones.retain(|item| {
        let Some(timestamp) = item
            .get("updatedAt")
            .and_then(Value::as_str)
            .or_else(|| item.get("savedAt").and_then(Value::as_str))
        else {
            return true;
        };
        match DateTime::parse_from_rfc3339(timestamp) {
            Ok(when) => now.signed_duration_since(when.with_timezone(&Utc)) < retention,
            Err(_) => true,
        }
    });
}

fn prune_document_tombstones(doc: &Value, now: DateTime<Utc>) -> Value {
    let Some(obj) = doc.as_object() else {
        return doc.clone();
    };
    let schema = obj.get("schema").and_then(Value::as_u64).unwrap_or(1);
    let characters = obj.get("characters").cloned().unwrap_or_else(|| json!([]));
    let mut tombstones = obj
        .get("tombstones")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    prune_tombstones(&mut tombstones, now);
    json!({
        "schema": schema,
        "characters": characters,
        "tombstones": tombstones
    })
}

fn find_conflicts(local: &Value, remote: &Value, base: &Value) -> Vec<MergeConflict> {
    let base_chars = document_map(base, "characters");
    let base_tombs = document_map(base, "tombstones");
    let local_chars = document_map(local, "characters");
    let local_tombs = document_map(local, "tombstones");
    let remote_chars = document_map(remote, "characters");
    let remote_tombs = document_map(remote, "tombstones");

    let mut ids: Vec<String> = Vec::new();
    for map in [
        &base_chars,
        &base_tombs,
        &local_chars,
        &local_tombs,
        &remote_chars,
        &remote_tombs,
    ] {
        for id in map.keys() {
            if !ids.contains(id) {
                ids.push(id.clone());
            }
        }
    }
    ids.sort();

    let mut conflicts = Vec::new();
    for id in ids {
        let base_char = base_chars.get(&id);
        let base_tomb = base_tombs.get(&id);
        let local_char = local_chars.get(&id);
        let local_tomb = local_tombs.get(&id);
        let remote_char = remote_chars.get(&id);
        let remote_tomb = remote_tombs.get(&id);
        let local_changed = local_char != base_char || local_tomb != base_tomb;
        let remote_changed = remote_char != base_char || remote_tomb != base_tomb;
        if !(local_changed && remote_changed) {
            continue;
        }
        let same_outcome = if local_char.is_some() || remote_char.is_some() {
            local_char == remote_char
        } else {
            local_tomb.is_some() == remote_tomb.is_some()
        };
        if same_outcome {
            continue;
        }
        let name = [local_char, remote_char, base_char]
            .into_iter()
            .flatten()
            .find_map(|value| {
                value
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
            })
            .unwrap_or(&id)
            .to_string();
        conflicts.push(MergeConflict { id, name });
    }
    conflicts
}

fn merge_documents(
    local: &Value,
    remote: &Value,
    base: Option<&Value>,
) -> (Value, Vec<MergeConflict>) {
    merge_documents_at(local, remote, base, Utc::now())
}

fn merge_documents_at(
    local: &Value,
    remote: &Value,
    base: Option<&Value>,
    now: DateTime<Utc>,
) -> (Value, Vec<MergeConflict>) {
    let base_chars = base.map(|doc| document_map(doc, "characters"));
    let base_tombs = base.map(|doc| document_map(doc, "tombstones"));
    let local_chars = document_map(local, "characters");
    let local_tombs = document_map(local, "tombstones");
    let remote_chars = document_map(remote, "characters");
    let remote_tombs = document_map(remote, "tombstones");

    // Three-way pick for one id. `base` is None when there is no base document
    // (older caches), Some(None) when the base exists but had no entry, and
    // Some(Some(value)) when the base had an entry.
    let pick = |local_v: Option<&Value>, remote_v: Option<&Value>, base_v: Option<Option<&Value>>| -> Option<Value> {
        let pick_newer = |l: &Value, r: &Value| {
            let l_ts = item_timestamp(l);
            let r_ts = item_timestamp(r);
            if should_replace(&l_ts, l, &r_ts, r) { r.clone() } else { l.clone() }
        };
        match base_v {
            None => match (local_v, remote_v) {
                (Some(l), Some(r)) => Some(pick_newer(l, r)),
                (Some(l), None) => Some(l.clone()),
                (None, Some(r)) => Some(r.clone()),
                (None, None) => None,
            },
            Some(base_value) => {
                let local_changed = local_v != base_value;
                let remote_changed = remote_v != base_value;
                match (local_changed, remote_changed) {
                    (false, false) => base_value.cloned(),
                    (true, false) => local_v.cloned(),
                    (false, true) => remote_v.cloned(),
                    (true, true) => {
                        if local_v == remote_v {
                            return local_v.cloned();
                        }
                        match (local_v, remote_v) {
                            (Some(l), Some(r)) => Some(pick_newer(l, r)),
                            (Some(l), None) => Some(l.clone()),
                            (None, Some(r)) => Some(r.clone()),
                            (None, None) => None,
                        }
                    }
                }
            }
        }
    };

    let mut order: Vec<String> = Vec::new();
    let mut push_id = |id: &str, order: &mut Vec<String>| {
        if !order.iter().any(|existing| existing == id) {
            order.push(id.to_string());
        }
    };
    for doc in [local, remote] {
        if let Some(list) = doc.get("characters").and_then(Value::as_array) {
            for item in list {
                if let Some(id) = item.get("id").and_then(Value::as_str) {
                    push_id(id, &mut order);
                }
            }
        }
    }
    for id in local_tombs
        .keys()
        .chain(remote_tombs.keys())
        .chain(base_tombs.iter().flat_map(|m| m.keys()))
        .chain(base_chars.iter().flat_map(|m| m.keys()))
    {
        push_id(id, &mut order);
    }

    let mut chars: HashMap<String, (String, Value)> = HashMap::new();
    let mut tombs: HashMap<String, (String, Value)> = HashMap::new();
    let mut tomb_ids: Vec<String> = Vec::new();
    for id in &order {
        let base_c = base_chars.as_ref().map(|m| m.get(id));
        let base_t = base_tombs.as_ref().map(|m| m.get(id));
        if let Some(chosen) = pick(local_chars.get(id), remote_chars.get(id), base_c) {
            chars.insert(id.clone(), (item_timestamp(&chosen), chosen));
        }
        if let Some(chosen) = pick(local_tombs.get(id), remote_tombs.get(id), base_t) {
            tombs.insert(id.clone(), (item_timestamp(&chosen), chosen));
            tomb_ids.push(id.clone());
        }
    }

    let mut characters = Vec::new();
    for id in &order {
        let Some((char_ts, char_value)) = chars.get(id) else {
            continue;
        };
        if let Some((tomb_ts, _)) = tombs.get(id) {
            if tomb_ts >= char_ts {
                continue;
            }
        }
        characters.push(char_value.clone());
    }

    tomb_ids.sort();
    tomb_ids.dedup();
    let mut tombstones = Vec::new();
    for id in &tomb_ids {
        let Some((tomb_ts, tomb_value)) = tombs.get(id) else {
            continue;
        };
        if let Some((char_ts, _)) = chars.get(id) {
            if char_ts > tomb_ts {
                continue;
            }
        }
        tombstones.push(tomb_value.clone());
    }
    prune_tombstones(&mut tombstones, now);
    let conflicts = base
        .map(|base_doc| find_conflicts(local, remote, base_doc))
        .unwrap_or_default();

    let schema = local
        .get("schema")
        .and_then(Value::as_u64)
        .or_else(|| remote.get("schema").and_then(Value::as_u64))
        .unwrap_or(1);
    (
        json!({
            "schema": schema,
            "characters": characters,
            "tombstones": tombstones
        }),
        conflicts,
    )
}

fn document_has_data(doc: &Value) -> bool {
    let has_chars = doc
        .get("characters")
        .and_then(Value::as_array)
        .map(|items| !items.is_empty())
        .unwrap_or(false);
    let has_tombs = doc
        .get("tombstones")
        .and_then(Value::as_array)
        .map(|items| !items.is_empty())
        .unwrap_or(false);
    has_chars || has_tombs
}

fn local_differs_from_base(cache: &CacheFile) -> bool {
    match (&cache.document, &cache.base_document) {
        (Some(doc), Some(base)) => {
            let doc = normalize_document(Some(doc.clone())).unwrap_or_else(|_| empty_document());
            let base = normalize_document(Some(base.clone())).unwrap_or_else(|_| empty_document());
            doc != base
        }
        (Some(_), None) => true,
        _ => false,
    }
}

fn friendly_reqwest_error(err: &reqwest::Error) -> String {
    if err.is_connect() || err.is_timeout() {
        "Could not reach the host. Check the URL and that the host service is running.".to_string()
    } else {
        format!("Host request failed: {err}")
    }
}

#[tauri::command]
pub fn load_store(app: tauri::AppHandle) -> Result<String, String> {
    let cache = read_cache(&cache_path(&app)?)?;
    let configured = matches!(load_remote_config(&app), Ok(Some(_)));
    Ok(response_payload(cache, configured, false, "Loaded local cache."))
}

#[tauri::command]
pub async fn save_store(
    app: tauri::AppHandle,
    document: String,
    state: State<'_, RemoteState>,
) -> Result<String, String> {
    let parsed: Value =
        serde_json::from_str(&document).map_err(|e| format!("Could not read data to save: {e}"))?;
    let normalized = normalize_document(Some(parsed))?;

    let _guard = state.lock.lock().await;
    let path = cache_path(&app)?;
    let mut cache = read_cache(&path)?;
    cache.document = Some(normalized);
    cache.updated_at = Some(now_iso());
    cache.pending = true;
    write_cache_atomic(&path, &cache)?;
    let configured = matches!(load_remote_config(&app), Ok(Some(_)));
    Ok(response_payload(cache, configured, false, "Saved locally."))
}

async fn sync_store_inner(
    app: tauri::AppHandle,
    state: State<'_, RemoteState>,
    force_push: bool,
) -> Result<String, String> {
    let _guard = state.lock.lock().await;
    let path = cache_path(&app)?;
    let mut cache = read_cache(&path)?;

    let cfg = match load_remote_config(&app) {
        Ok(Some(cfg)) => cfg,
        Ok(None) => return Ok(response_payload(cache, false, false, "No host configured.")),
        Err(err) => {
            cache.last_sync_error = Some(err.clone());
            let _ = write_cache_atomic(&path, &cache);
            return Ok(response_payload(cache, false, false, &err));
        }
    };

    // Treat local edits as pending even if the flag was lost, and let the
    // explicit Save to Host action push the local document unconditionally.
    if local_differs_from_base(&cache) || (force_push && cache.document.is_some()) {
        cache.pending = true;
    }

    let client = match build_client(2000, 8) {
        Ok(client) => client,
        Err(err) => {
            cache.last_sync_error = Some(err.clone());
            let _ = write_cache_atomic(&path, &cache);
            return Ok(response_payload(cache, true, false, &err));
        }
    };

    let mut remote = match fetch_remote(&client, &cfg).await {
        Ok(remote) => remote,
        Err(err) => {
            cache.last_sync_error = Some(err.clone());
            let _ = write_cache_atomic(&path, &cache);
            return Ok(response_payload(cache, true, false, &err));
        }
    };

    for _ in 0..4 {
        if cache.pending {
            let local_doc = normalize_document(cache.document.clone())?;
            let (merged, conflicts) = match remote.document.clone() {
                Some(remote_doc) => merge_documents(
                    &local_doc,
                    &normalize_document(Some(remote_doc))?,
                    cache.base_document.as_ref(),
                ),
                None => (prune_document_tombstones(&local_doc, Utc::now()), Vec::new()),
            };
            match put_remote(&client, &cfg, remote.revision, &merged).await {
                Ok(saved) => {
                    cache.revision = saved.revision;
                    cache.updated_at = saved.updated_at;
                    cache.document = saved.document.clone();
                    cache.base_document = saved.document;
                    cache.pending = false;
                    cache.last_synced_at = Some(now_iso());
                    cache.last_sync_error = None;
                    write_cache_atomic(&path, &cache)?;
                    let message = if force_push { "Saved to host." } else { "Synced with host." };
                    return Ok(response_payload_with_conflicts(
                        cache,
                        true,
                        true,
                        message,
                        &conflicts,
                    ));
                }
                Err(PutFailure::Conflict(current)) => {
                    remote = current;
                    continue;
                }
                Err(PutFailure::Failed(err)) => {
                    cache.last_sync_error = Some(err.clone());
                    let _ = write_cache_atomic(&path, &cache);
                    return Ok(response_payload(cache, true, false, &err));
                }
            }
        }

        if let Some(remote_doc) = remote.document.clone() {
            let normalized = normalize_document(Some(remote_doc))?;
            let pruned = prune_document_tombstones(&normalized, Utc::now());
            if pruned != normalized {
                cache.document = Some(pruned);
                cache.pending = true;
                continue;
            }
            cache.revision = remote.revision;
            cache.updated_at = remote.updated_at.clone();
            cache.document = Some(pruned.clone());
            cache.base_document = Some(pruned);
            cache.pending = false;
            cache.last_synced_at = Some(now_iso());
            cache.last_sync_error = None;
            write_cache_atomic(&path, &cache)?;
            return Ok(response_payload(cache, true, true, "Synced with host."));
        }

        let has_local_data = cache
            .document
            .as_ref()
            .map(document_has_data)
            .unwrap_or(false);
        if has_local_data {
            cache.pending = true;
            continue;
        }

        cache.revision = remote.revision;
        cache.updated_at = remote.updated_at.clone();
        cache.document = None;
        cache.base_document = None;
        cache.pending = false;
        cache.last_synced_at = Some(now_iso());
        cache.last_sync_error = None;
        write_cache_atomic(&path, &cache)?;
        return Ok(response_payload(
            cache,
            true,
            true,
            "Connected. No data has been saved yet.",
        ));
    }

    let message = "The host data changed during sync. Try again.";
    cache.last_sync_error = Some(message.to_string());
    let _ = write_cache_atomic(&path, &cache);
    Ok(response_payload(cache, true, false, message))
}

#[tauri::command]
pub async fn sync_store(
    app: tauri::AppHandle,
    state: State<'_, RemoteState>,
) -> Result<String, String> {
    sync_store_inner(app, state, false).await
}

#[tauri::command]
pub async fn push_store(
    app: tauri::AppHandle,
    state: State<'_, RemoteState>,
) -> Result<String, String> {
    sync_store_inner(app, state, true).await
}

#[tauri::command]
pub async fn remote_import_app_data(
    app: tauri::AppHandle,
    data: String,
    state: State<'_, RemoteState>,
) -> Result<String, String> {
    let raw: Value = serde_json::from_str(strip_bom(&data)).map_err(|_| {
        "That file is not valid JSON. Choose companion-data.json from the app-data folder.".to_string()
    })?;
    let document_value = raw.get("document").cloned().unwrap_or(raw);
    let imported = normalize_document(Some(document_value)).map_err(|_| {
        "That file does not contain Supple Companion app data. Choose companion-data.json from the app-data folder.".to_string()
    })?;

    let _guard = state.lock.lock().await;
    let cfg = load_remote_config(&app)?
        .ok_or_else(|| "Set the host URL and token first.".to_string())?;
    let client = build_client(2000, 20)?;
    let mut remote = fetch_remote(&client, &cfg).await?;

    for _ in 0..4 {
        let merged = match remote.document.clone() {
            Some(remote_doc) => {
                let (merged, _) = merge_documents(
                    &imported,
                    &normalize_document(Some(remote_doc))?,
                    None,
                );
                merged
            }
            None => imported.clone(),
        };
        match import_remote(&client, &cfg, remote.revision, &merged).await {
            Ok(saved) => {
                let count = saved
                    .document
                    .as_ref()
                    .and_then(|doc| doc.get("characters"))
                    .and_then(Value::as_array)
                    .map(|items| items.len())
                    .unwrap_or(0);
                let path = cache_path(&app)?;
                let mut cache = read_cache(&path)?;
                cache.revision = saved.revision;
                cache.updated_at = saved.updated_at;
                cache.document = saved.document.clone();
                cache.base_document = saved.document;
                cache.pending = false;
                cache.last_synced_at = Some(now_iso());
                cache.last_sync_error = None;
                write_cache_atomic(&path, &cache)?;
                let message = format!(
                    "Uploaded app data to host. {} character{} synced.",
                    count,
                    if count == 1 { "" } else { "s" }
                );
                return Ok(response_payload(cache, true, true, &message));
            }
            Err(PutFailure::Conflict(current)) => {
                remote = current;
                continue;
            }
            Err(PutFailure::Failed(err)) => {
                return Err(err);
            }
        }
    }
    Err("The host data changed during upload. Try again.".to_string())
}

#[tauri::command]
pub fn remote_get_config(app: tauri::AppHandle) -> Result<String, String> {
    let cfg = load_remote_config(&app)?;
    Ok(config_payload(cfg.as_ref()))
}

#[tauri::command]
pub async fn remote_set_config(
    app: tauri::AppHandle,
    url: String,
    token: String,
    state: State<'_, RemoteState>,
) -> Result<String, String> {
    let url = normalize_url(&url)?;
    let token = token.trim().to_string();
    let _guard = state.lock.lock().await;
    let path = config_path(&app)?;
    if url.is_empty() && token.is_empty() {
        let _ = fs::remove_file(&path);
        return Ok(config_payload(None));
    }
    if url.is_empty() || token.is_empty() {
        return Err("Enter both a host URL and token.".to_string());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
    }
    let cfg = RemoteConfig { url, token };
    let text = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;
    fs::write(&path, text).map_err(|e| format!("Could not save {}: {e}", path.display()))?;
    Ok(config_payload(Some(&cfg)))
}

#[tauri::command]
pub async fn remote_test(url: String, token: String) -> Result<String, String> {
    let url = match normalize_url(&url) {
        Ok(url) => url,
        Err(err) => return Ok(json!({ "ok": false, "message": err }).to_string()),
    };
    let token = token.trim().to_string();
    if url.is_empty() || token.is_empty() {
        return Ok(json!({ "ok": false, "message": "Enter both a host URL and token." }).to_string());
    }
    let client = match build_client(4000, 6) {
        Ok(client) => client,
        Err(err) => return Ok(json!({ "ok": false, "message": err }).to_string()),
    };
    let resp = match client
        .get(format!("{url}/api/v1/ping"))
        .bearer_auth(&token)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            return Ok(json!({ "ok": false, "message": friendly_reqwest_error(&err) }).to_string());
        }
    };
    let status = resp.status();
    if status.as_u16() == 401 {
        return Ok(json!({ "ok": false, "message": "The host rejected the token." }).to_string());
    }
    if !status.is_success() {
        return Ok(json!({
            "ok": false,
            "message": format!("Host returned HTTP {}.", status.as_u16())
        })
        .to_string());
    }
    let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    let service = body
        .get("service")
        .and_then(Value::as_str)
        .unwrap_or("Supple Companion Host");
    let version = body.get("version").and_then(Value::as_str).unwrap_or("");
    let message = if version.is_empty() {
        format!("Connected to {service}.")
    } else {
        format!("Connected to {service} {version}.")
    };
    Ok(json!({
        "ok": true,
        "message": message,
        "service": service,
        "version": version
    })
    .to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixed_now() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-12-29T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc)
    }

    #[test]
    fn merge_prefers_newer_character() {
        let local = json!({
            "schema": 1,
            "characters": [
                { "id": "a", "name": "Older", "updatedAt": "2026-12-24T10:00:00.000Z" }
            ],
            "tombstones": []
        });
        let remote = json!({
            "schema": 1,
            "characters": [
                { "id": "a", "name": "Newer", "updatedAt": "2026-12-24T11:00:00.000Z" },
                { "id": "b", "name": "Remote", "updatedAt": "2026-12-24T09:00:00.000Z" }
            ],
            "tombstones": []
        });
        let (merged, conflicts) = merge_documents_at(&local, &remote, None, fixed_now());
        assert!(conflicts.is_empty());
        let chars = merged["characters"].as_array().unwrap();
        assert_eq!(chars.len(), 2);
        assert_eq!(chars[0]["name"], "Newer");
    }

    #[test]
    fn merge_keeps_newer_delete() {
        let local = json!({
            "schema": 1,
            "characters": [
                { "id": "a", "name": "Gone", "updatedAt": "2026-12-24T10:00:00.000Z" }
            ],
            "tombstones": []
        });
        let remote = json!({
            "schema": 1,
            "characters": [],
            "tombstones": [
                { "id": "a", "updatedAt": "2026-12-24T11:00:00.000Z" }
            ]
        });
        let (merged, conflicts) = merge_documents_at(&local, &remote, None, fixed_now());
        assert!(conflicts.is_empty());
        assert_eq!(merged["characters"].as_array().unwrap().len(), 0);
        assert_eq!(merged["tombstones"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn merge_reports_conflict_when_both_sides_change_same_character() {
        let base = json!({
            "schema": 1,
            "characters": [
                { "id": "a", "name": "Hero", "notes": "base", "updatedAt": "2026-12-24T10:00:00.000Z" }
            ],
            "tombstones": []
        });
        let local = json!({
            "schema": 1,
            "characters": [
                { "id": "a", "name": "Hero", "notes": "local", "updatedAt": "2026-12-24T11:00:00.000Z" }
            ],
            "tombstones": []
        });
        let remote = json!({
            "schema": 1,
            "characters": [
                { "id": "a", "name": "Hero", "notes": "remote", "updatedAt": "2026-12-24T12:00:00.000Z" }
            ],
            "tombstones": []
        });
        let (merged, conflicts) =
            merge_documents_at(&local, &remote, Some(&base), fixed_now());
        assert_eq!(merged["characters"][0]["notes"], "remote");
        assert_eq!(
            conflicts,
            vec![MergeConflict {
                id: "a".to_string(),
                name: "Hero".to_string()
            }]
        );
    }

    #[test]
    fn merge_does_not_report_one_sided_change() {
        let base = json!({
            "schema": 1,
            "characters": [
                { "id": "a", "name": "Hero", "notes": "base", "updatedAt": "2026-12-24T10:00:00.000Z" }
            ],
            "tombstones": []
        });
        let changed = json!({
            "schema": 1,
            "characters": [
                { "id": "a", "name": "Hero", "notes": "changed", "updatedAt": "2026-12-24T11:00:00.000Z" }
            ],
            "tombstones": []
        });
        let (_, conflicts) = merge_documents_at(&changed, &base, Some(&base), fixed_now());
        assert!(conflicts.is_empty());
        let (_, conflicts) = merge_documents_at(&base, &changed, Some(&base), fixed_now());
        assert!(conflicts.is_empty());
    }

    #[test]
    fn merge_allows_same_delete_on_both_sides() {
        let base = json!({
            "schema": 1,
            "characters": [
                { "id": "a", "name": "Hero", "updatedAt": "2026-12-24T10:00:00.000Z" }
            ],
            "tombstones": []
        });
        let local = json!({
            "schema": 1,
            "characters": [],
            "tombstones": [
                { "id": "a", "updatedAt": "2026-12-24T11:00:00.000Z" }
            ]
        });
        let remote = json!({
            "schema": 1,
            "characters": [],
            "tombstones": [
                { "id": "a", "updatedAt": "2026-12-24T12:00:00.000Z" }
            ]
        });
        let (merged, conflicts) =
            merge_documents_at(&local, &remote, Some(&base), fixed_now());
        assert!(conflicts.is_empty());
        assert_eq!(merged["characters"].as_array().unwrap().len(), 0);
        assert_eq!(merged["tombstones"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn merge_prunes_old_tombstones() {
        let local = json!({
            "schema": 1,
            "characters": [],
            "tombstones": [
                { "id": "old", "updatedAt": "2026-11-01T00:00:00.000Z" },
                { "id": "recent", "updatedAt": "2026-12-20T00:00:00.000Z" }
            ]
        });
        let remote = json!({
            "schema": 1,
            "characters": [],
            "tombstones": []
        });
        let (merged, conflicts) = merge_documents_at(&local, &remote, None, fixed_now());
        assert!(conflicts.is_empty());
        let tombs = merged["tombstones"].as_array().unwrap();
        assert_eq!(tombs.len(), 1);
        assert_eq!(tombs[0]["id"], "recent");
    }

    #[test]
    fn merge_keeps_local_change_when_remote_unchanged_even_with_older_clock() {
        let base = json!({
            "schema": 1,
            "characters": [
                { "id": "a", "name": "Hero", "notes": "base", "updatedAt": "2026-12-24T10:00:00.000Z" }
            ],
            "tombstones": []
        });
        let local = json!({
            "schema": 1,
            "characters": [
                { "id": "a", "name": "Hero", "notes": "local edit", "updatedAt": "2026-12-23T09:00:00.000Z" }
            ],
            "tombstones": []
        });
        let (merged, conflicts) = merge_documents_at(&local, &base, Some(&base), fixed_now());
        assert!(conflicts.is_empty());
        assert_eq!(merged["characters"][0]["notes"], "local edit");

        let (merged, conflicts) = merge_documents_at(&base, &local, Some(&base), fixed_now());
        assert!(conflicts.is_empty());
        assert_eq!(merged["characters"][0]["notes"], "local edit");
    }

    #[test]
    fn merge_applies_local_delete_even_with_older_clock() {
        let base = json!({
            "schema": 1,
            "characters": [
                { "id": "a", "name": "Hero", "updatedAt": "2026-12-24T10:00:00.000Z" }
            ],
            "tombstones": []
        });
        let local = json!({
            "schema": 1,
            "characters": [],
            "tombstones": [
                { "id": "a", "updatedAt": "2026-12-23T09:00:00.000Z" }
            ]
        });
        let (merged, conflicts) = merge_documents_at(&local, &base, Some(&base), fixed_now());
        assert!(conflicts.is_empty());
        assert_eq!(merged["characters"].as_array().unwrap().len(), 0);
        assert_eq!(merged["tombstones"].as_array().unwrap().len(), 1);

        let (merged, conflicts) = merge_documents_at(&local, &local, Some(&base), fixed_now());
        assert!(conflicts.is_empty());
        assert_eq!(merged["characters"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn merge_syncs_recreated_character_over_tombstone() {
        let base = json!({
            "schema": 1,
            "characters": [],
            "tombstones": [
                { "id": "a", "updatedAt": "2026-12-24T10:00:00.000Z" }
            ]
        });
        let local = json!({
            "schema": 1,
            "characters": [
                { "id": "a", "name": "Hero", "updatedAt": "2026-12-23T09:00:00.000Z" }
            ],
            "tombstones": []
        });
        let (merged, conflicts) = merge_documents_at(&local, &base, Some(&base), fixed_now());
        assert!(conflicts.is_empty());
        assert_eq!(merged["characters"].as_array().unwrap().len(), 1);
        assert_eq!(merged["characters"][0]["name"], "Hero");
    }

    #[test]
    fn local_differs_from_base_detects_unsynced_changes() {
        let doc = json!({ "schema": 1, "characters": [{ "id": "a", "name": "Local" }], "tombstones": [] });
        let base = json!({ "schema": 1, "characters": [{ "id": "a", "name": "Base" }], "tombstones": [] });
        let mut cache = CacheFile::default();
        assert!(!local_differs_from_base(&cache));
        cache.document = Some(doc.clone());
        assert!(local_differs_from_base(&cache));
        cache.base_document = Some(base);
        assert!(local_differs_from_base(&cache));
        cache.base_document = Some(doc.clone());
        assert!(!local_differs_from_base(&cache));
        cache.document = None;
        assert!(!local_differs_from_base(&cache));
    }

    #[test]
    fn url_requires_http_scheme() {
        assert!(normalize_url("192.168.1.5:47832").is_err());
        assert_eq!(
            normalize_url("http://192.168.1.5:47832/").unwrap(),
            "http://192.168.1.5:47832"
        );
    }
}
