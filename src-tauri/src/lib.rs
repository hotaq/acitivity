use std::{
    cmp::Ordering,
    collections::HashMap,
    io::Read,
    process::Command,
    sync::Mutex,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use flate2::read::ZlibDecoder;
use reqwest::{blocking::Client, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sysinfo::{CpuExt, NetworkExt, NetworksExt, PidExt, ProcessExt, System, SystemExt};
use tauri::{Emitter, Manager};

type SharedSystem = Mutex<System>;

struct AppState {
    system: SharedSystem,
    network_baseline: Mutex<Option<NetworkBaseline>>,
}

struct NetworkBaseline {
    timestamp: SystemTime,
    received: u64,
    transmitted: u64,
    per_interface: HashMap<String, InterfaceBaseline>,
}

#[derive(Clone)]
struct InterfaceBaseline {
    received: u64,
    transmitted: u64,
}

#[derive(Serialize, Clone)]
struct ProcessSnapshot {
    pid: u32,
    name: String,
    cpu_usage: f32,
    memory_kib: u64,
}

#[derive(Serialize, Clone)]
struct DashboardSnapshot {
    timestamp: u64,
    cpu_usage: f32,
    memory_used_kib: u64,
    memory_total_kib: u64,
    swap_used_kib: u64,
    swap_total_kib: u64,
    load_average_one: f64,
    processes: Vec<ProcessSnapshot>,
    network: NetworkSnapshot,
}

#[derive(Serialize, Clone)]
struct NetworkSnapshot {
    down_kib_per_sec: f64,
    up_kib_per_sec: f64,
    total_received_kib: u64,
    total_transmitted_kib: u64,
    interfaces: Vec<InterfaceSnapshot>,
}

#[derive(Serialize, Clone)]
struct InterfaceSnapshot {
    name: String,
    down_kib_per_sec: f64,
    up_kib_per_sec: f64,
    total_received_kib: u64,
    total_transmitted_kib: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum PlaybackState {
    Inactive,
    Stopped,
    Paused,
    Playing,
}

impl Default for PlaybackState {
    fn default() -> Self {
        Self::Inactive
    }
}

#[derive(Serialize)]
struct TrackPlayback {
    title: String,
    artist: String,
    album: String,
    source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    artwork_url: Option<String>,
    duration_sec: f32,
    position_sec: f32,
}

#[derive(Serialize, Default)]
struct NowPlaying {
    state: PlaybackState,
    #[serde(skip_serializing_if = "Option::is_none")]
    track: Option<TrackPlayback>,
}

#[derive(Serialize, Clone)]
struct LyricLine {
    #[serde(skip_serializing_if = "Option::is_none")]
    timestamp_ms: Option<u32>,
    text: String,
}

#[derive(Serialize, Clone)]
struct LyricsPayload {
    provider: String,
    synced: bool,
    lines: Vec<LyricLine>,
}


#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[tauri::command]
fn get_dashboard_snapshot(state: tauri::State<AppState>) -> DashboardSnapshot {
    read_snapshot(&state)
}

fn read_snapshot(app_state: &AppState) -> DashboardSnapshot {
    let mut system = app_state.system.lock().expect("system lock poisoned");

    system.refresh_memory();
    system.refresh_processes();
    system.refresh_cpu();
    system.refresh_networks_list();
    system.refresh_networks();
    thread::sleep(Duration::from_millis(200));
    system.refresh_cpu();
    system.refresh_networks();

    let load_average = system.load_average();

    let mut processes: Vec<ProcessSnapshot> = system
        .processes()
        .values()
        .map(|process| ProcessSnapshot {
            pid: process.pid().as_u32(),
            name: process.name().to_string(),
            cpu_usage: process.cpu_usage(),
            memory_kib: process.memory(),
        })
        .collect();

    processes.sort_by(|a, b| {
        b.cpu_usage
            .partial_cmp(&a.cpu_usage)
            .unwrap_or(Ordering::Equal)
    });
    processes.truncate(5);

    let mut total_received: u64 = 0;
    let mut total_transmitted: u64 = 0;
    for (_, data) in system.networks().iter() {
        total_received = total_received.saturating_add(data.total_received());
        total_transmitted = total_transmitted.saturating_add(data.total_transmitted());
    }

    let now = SystemTime::now();
    let mut down_kib_per_sec = 0.0;
    let mut up_kib_per_sec = 0.0;
    let mut interface_snapshots: Vec<InterfaceSnapshot> = Vec::new();

    {
        let mut baseline = app_state
            .network_baseline
            .lock()
            .expect("network baseline lock poisoned");

        if let Some(prev) = baseline.as_ref() {
            if let Ok(elapsed) = now.duration_since(prev.timestamp) {
                let secs = elapsed.as_secs_f64();
                if secs > 0.0 {
                    let delta_recv = total_received.saturating_sub(prev.received);
                    let delta_trans = total_transmitted.saturating_sub(prev.transmitted);
                    down_kib_per_sec = (delta_recv as f64 / 1024.0) / secs;
                    up_kib_per_sec = (delta_trans as f64 / 1024.0) / secs;

                    for (name, data) in system.networks().iter() {
                        let prev_iface = prev
                            .per_interface
                            .get(name)
                            .cloned()
                            .unwrap_or(InterfaceBaseline {
                                received: data.total_received(),
                                transmitted: data.total_transmitted(),
                            });

                        let delta_iface_recv =
                            data.total_received().saturating_sub(prev_iface.received);
                        let delta_iface_trans =
                            data.total_transmitted().saturating_sub(prev_iface.transmitted);

                        let iface_down = (delta_iface_recv as f64 / 1024.0) / secs;
                        let iface_up = (delta_iface_trans as f64 / 1024.0) / secs;

                        interface_snapshots.push(InterfaceSnapshot {
                            name: name.clone(),
                            down_kib_per_sec: iface_down.max(0.0),
                            up_kib_per_sec: iface_up.max(0.0),
                            total_received_kib: data.total_received() / 1024,
                            total_transmitted_kib: data.total_transmitted() / 1024,
                        });
                    }
                }
            }
        }

        if interface_snapshots.is_empty() {
            for (name, data) in system.networks().iter() {
                interface_snapshots.push(InterfaceSnapshot {
                    name: name.clone(),
                    down_kib_per_sec: 0.0,
                    up_kib_per_sec: 0.0,
                    total_received_kib: data.total_received() / 1024,
                    total_transmitted_kib: data.total_transmitted() / 1024,
                });
            }
        }

        let mut per_interface = HashMap::new();
        for (name, data) in system.networks().iter() {
            per_interface.insert(
                name.clone(),
                InterfaceBaseline {
                    received: data.total_received(),
                    transmitted: data.total_transmitted(),
                },
            );
        }

        *baseline = Some(NetworkBaseline {
            timestamp: now,
            received: total_received,
            transmitted: total_transmitted,
            per_interface,
        });
    }

    interface_snapshots.sort_by(|a, b| {
        let a_total = a.down_kib_per_sec + a.up_kib_per_sec;
        let b_total = b.down_kib_per_sec + b.up_kib_per_sec;
        b_total
            .partial_cmp(&a_total)
            .unwrap_or(Ordering::Equal)
    });
    interface_snapshots.truncate(3);

    let timestamp = now
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();

    DashboardSnapshot {
        timestamp,
        cpu_usage: system.global_cpu_info().cpu_usage(),
        memory_used_kib: system.used_memory(),
        memory_total_kib: system.total_memory(),
        swap_used_kib: system.used_swap(),
        swap_total_kib: system.total_swap(),
        load_average_one: load_average.one,
        processes,
        network: NetworkSnapshot {
            down_kib_per_sec,
            up_kib_per_sec,
            total_received_kib: total_received / 1024,
            total_transmitted_kib: total_transmitted / 1024,
            interfaces: interface_snapshots,
        },
    }
}

#[tauri::command]
fn get_now_playing() -> NowPlaying {
    if let Ok(Some(now)) = capture_spotify() {
        return now;
    }

    if let Ok(Some(now)) = capture_music() {
        return now;
    }

    NowPlaying::default()
}

#[tauri::command]
fn get_synced_lyrics(
    title: String,
    artist: String,
    duration_sec: Option<f32>,
) -> Result<LyricsPayload, String> {
    if title.trim().is_empty() {
        return Err("Track title required for lyrics lookup".into());
    }

    if artist.trim().is_empty() {
        return Err("Track artist required for lyrics lookup".into());
    }

    let provider = std::env::var("LYRICS_PROVIDER").unwrap_or_else(|_| "musixmatch".to_string());

    match provider.to_ascii_lowercase().as_str() {
        "musixmatch" => fetch_musixmatch_lyrics(&title, &artist, duration_sec),
        "lrclib" => fetch_lrclib_lyrics(&title, &artist, duration_sec),
        other => Err(format!("Lyrics provider '{other}' is not supported")),
    }
}

fn capture_spotify() -> Result<Option<NowPlaying>, String> {
    const SCRIPT_LINES: [&str; 23] = [
        "tell application \"System Events\"",
        "  set spotifyRunning to (name of processes) contains \"Spotify\"",
        "end tell",
        "if spotifyRunning is false then",
        "  return \"INACTIVE\"",
        "end if",
        "tell application \"Spotify\"",
        "  if player state is stopped then",
        "    return \"STOPPED||Spotify\"",
        "  end if",
        "  set track_name to name of current track",
        "  set artist_name to artist of current track",
        "  set album_name to album of current track",
        "  try",
        "    set art_url to artwork url of current track",
        "  on error",
        "    set art_url to \"\"",
        "  end try",
        "  set duration_sec to duration of current track",
        "  set position_sec to player position",
        "  set state_label to player state as string",
        "  return state_label & \"||\" & track_name & \"||\" & artist_name & \"||\" & album_name & \"||\" & art_url & \"||\" & duration_sec & \"||\" & position_sec & \"||Spotify\"",
        "end tell",
    ];

    let output = run_osascript(&SCRIPT_LINES)?;
    parse_now_playing_output(output, "Spotify")
}

fn capture_music() -> Result<Option<NowPlaying>, String> {
    const SCRIPT_LINES: [&str; 28] = [
        "tell application \"System Events\"",
        "  set musicRunning to (name of processes) contains \"Music\"",
        "end tell",
        "if musicRunning is false then",
        "  return \"INACTIVE\"",
        "end if",
        "tell application \"Music\"",
        "  if player state is stopped then",
        "    return \"STOPPED||Apple Music\"",
        "  end if",
        "  set track_name to name of current track",
        "  set artist_name to artist of current track",
        "  set album_name to album of current track",
        "  try",
        "    set art_url to data of artwork 1 of current track",
        "    set art_url to \"data:image/jpeg;base64,\" & my encodeData(art_url)",
        "  on error",
        "    set art_url to \"\"",
        "  end try",
        "  set duration_sec to duration of current track",
        "  set position_sec to player position",
        "  set state_label to player state as string",
        "  return state_label & \"||\" & track_name & \"||\" & artist_name & \"||\" & album_name & \"||\" & art_url & \"||\" & duration_sec & \"||\" & position_sec & \"||Apple Music\"",
        "end tell",
        "on encodeData(theData)",
        "  set theString to do shell script \"python3 -c \\\"import base64, sys; print(base64.b64encode(sys.stdin.buffer.read()).decode())\\\"\" with input theData",
        "  return theString",
        "end encodeData",
    ];

    let output = run_osascript(&SCRIPT_LINES)?;
    parse_now_playing_output(output, "Apple Music")
}

fn run_osascript(lines: &[&str]) -> Result<String, String> {
    let mut command = Command::new("osascript");
    for line in lines {
        command.arg("-e").arg(line);
    }

    let output = command.output().map_err(|err| err.to_string())?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(stderr.trim().to_string());
    }

    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn parse_now_playing_output(raw: String, fallback_source: &str) -> Result<Option<NowPlaying>, String> {
    if raw.eq_ignore_ascii_case("inactive") {
        return Ok(None);
    }

    if raw.eq_ignore_ascii_case("stopped") || raw.starts_with("STOPPED||") {
        return Ok(Some(NowPlaying {
            state: PlaybackState::Stopped,
            track: None,
        }));
    }

    let fields: Vec<&str> = raw.split("||").collect();
    if fields.len() < 7 {
        return Err("Unexpected payload from media player".into());
    }

    let state = parse_playback_state(fields[0]);
    let title = fields[1].trim().to_string();
    let artist = fields[2].trim().to_string();
    let album = fields[3].trim().to_string();
    let artwork = fields[4].trim();
    let duration_raw = fields[5].trim().parse::<f32>().unwrap_or(0.0).max(0.0);
    let mut position_sec = fields[6]
        .trim()
        .parse::<f32>()
        .unwrap_or(0.0)
        .max(0.0);
    let source = fields
        .get(7)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .unwrap_or(fallback_source)
        .to_string();

    let duration_sec = if duration_raw > 0.0 {
        if duration_raw > 1000.0 {
            duration_raw / 1000.0
        } else {
            duration_raw
        }
    } else {
        0.0
    };

    if duration_sec > 0.0 {
        position_sec = position_sec.min(duration_sec);
    }

    Ok(Some(NowPlaying {
        state,
        track: Some(TrackPlayback {
            title,
            artist,
            album,
            source,
            artwork_url: (!artwork.is_empty()).then(|| artwork.to_string()),
            duration_sec,
            position_sec,
        }),
    }))
}

fn parse_playback_state(label: &str) -> PlaybackState {
    match label.trim().to_ascii_lowercase().as_str() {
        "playing" => PlaybackState::Playing,
        "paused" => PlaybackState::Paused,
        "stopped" => PlaybackState::Stopped,
        _ => PlaybackState::Inactive,
    }
}

fn fetch_musixmatch_lyrics(
    title: &str,
    artist: &str,
    duration_sec: Option<f32>,
) -> Result<LyricsPayload, String> {
    let api_key = std::env::var("MUSIXMATCH_API_KEY")
        .map_err(|_| "Missing MUSIXMATCH_API_KEY environment variable".to_string())?;

    let client = Client::new();

    if let Some(lines) =
        request_musixmatch_subtitles(&client, &api_key, title, artist, duration_sec)?
    {
        return Ok(LyricsPayload {
            provider: "musixmatch".into(),
            synced: true,
            lines,
        });
    }

    let lines = request_musixmatch_plain(&client, &api_key, title, artist, duration_sec)?;
    Ok(LyricsPayload {
        provider: "musixmatch".into(),
        synced: false,
        lines,
    })
}

fn fetch_lrclib_lyrics(
    title: &str,
    artist: &str,
    duration_sec: Option<f32>,
) -> Result<LyricsPayload, String> {
    let client = Client::new();

    let mut query = vec![
        ("track_name", title.to_string()),
        ("artist_name", artist.to_string()),
        ("limit", "1".to_string()),
    ];

    if let Some(duration) = duration_sec {
        if duration.is_finite() && duration > 0.0 {
            query.push(("duration", duration.round().to_string()));
        }
    }

    let response = client
        .get("https://lrclib.net/api/search")
        .query(&to_query_refs(&query))
        .send()
        .map_err(|err| format!("Failed to reach LRCLib search: {err}"))?;

    if response.status() == StatusCode::NOT_FOUND {
        return Err("Lyrics not found".into());
    }

    if !response.status().is_success() {
        let status = response.status();
        let body = response
            .text()
            .unwrap_or_else(|_| "Unable to read error payload".to_string());
        return Err(format!("LRCLib search failed with status {status}: {body}"));
    }

    let results: Value = response
        .json()
        .map_err(|err| format!("Failed to parse LRCLib search response: {err}"))?;

    let first = results
        .as_array()
        .and_then(|array| array.first())
        .ok_or_else(|| "Lyrics not found".to_string())?;

    let synced_text = first
        .get("syncedLyrics")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty());

    if let Some(synced) = synced_text {
        let lines = normalize_synced_lines(parse_lrc_lines(synced));
        if !lines.is_empty() {
            return Ok(LyricsPayload {
                provider: "lrclib".into(),
                synced: true,
                lines,
            });
        }
    }

    let plain_text = first
        .get("plainLyrics")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty());

    if let Some(plain) = plain_text {
        let lines = parse_plain_lyrics(plain);
        if !lines.is_empty() {
            return Ok(LyricsPayload {
                provider: "lrclib".into(),
                synced: false,
                lines,
            });
        }
    }

    Err("Lyrics not found".into())
}

fn request_musixmatch_subtitles(
    client: &Client,
    api_key: &str,
    title: &str,
    artist: &str,
    duration_sec: Option<f32>,
) -> Result<Option<Vec<LyricLine>>, String> {
    let mut query = musixmatch_base_query(api_key, title, artist, duration_sec);
    query.push(("f_subtitle_length", "full".into()));
    query.push(("f_subtitle_length_max_deviation", "3".into()));
    query.push(("f_has_subtitle", "1".into()));

    let response = client
        .get("https://api.musixmatch.com/ws/1.1/matcher.subtitle.get")
        .query(&to_query_refs(&query))
        .send()
        .map_err(|err| format!("Failed to reach Musixmatch: {err}"))?;

    let value: Value = response
        .json()
        .map_err(|err| format!("Failed to parse Musixmatch response: {err}"))?;

    let status_code = value
        .pointer("/message/header/status_code")
        .and_then(|v| v.as_i64())
        .unwrap_or_default();

    if status_code == 404 {
        return Ok(None);
    }

    if status_code != 200 {
        return Err(format!(
            "Musixmatch subtitle lookup failed with status {status_code}"
        ));
    }

    if let Some(body) = value
        .pointer("/message/body/subtitle_list/0/subtitle/subtitle_body")
        .and_then(|v| v.as_str())
    {
        let lines = normalize_synced_lines(parse_musixmatch_subtitle_body(body));
        if !lines.is_empty() {
            return Ok(Some(lines));
        }
    }

    Ok(None)
}

fn request_musixmatch_plain(
    client: &Client,
    api_key: &str,
    title: &str,
    artist: &str,
    duration_sec: Option<f32>,
) -> Result<Vec<LyricLine>, String> {
    let query = musixmatch_base_query(api_key, title, artist, duration_sec);

    let response = client
        .get("https://api.musixmatch.com/ws/1.1/matcher.lyrics.get")
        .query(&to_query_refs(&query))
        .send()
        .map_err(|err| format!("Failed to reach Musixmatch: {err}"))?;

    let value: Value = response
        .json()
        .map_err(|err| format!("Failed to parse Musixmatch response: {err}"))?;

    let status_code = value
        .pointer("/message/header/status_code")
        .and_then(|v| v.as_i64())
        .unwrap_or_default();

    if status_code != 200 {
        return Err(format!(
            "Musixmatch lyrics lookup failed with status {status_code}"
        ));
    }

    let body = value
        .pointer("/message/body/lyrics/lyrics_body")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Lyrics not found".to_string())?;

    let lines = parse_plain_lyrics(body);
    if lines.is_empty() {
        Err("Lyrics not found".into())
    } else {
        Ok(lines)
    }
}

fn musixmatch_base_query(
    api_key: &str,
    title: &str,
    artist: &str,
    duration_sec: Option<f32>,
) -> Vec<(&'static str, String)> {
    let mut query = vec![
        ("format", "json".to_string()),
        ("q_track", title.to_string()),
        ("q_artist", artist.to_string()),
        ("apikey", api_key.to_string()),
        ("app_id", "activity-dashboard".to_string()),
    ];

    if let Some(duration) = duration_sec {
        if duration.is_finite() && duration > 0.0 {
            query.push(("q_duration", format!("{}", duration.round() as i32)));
        }
    }

    query
}

fn to_query_refs<'a>(query: &'a [(&'static str, String)]) -> Vec<(&'static str, &'a str)> {
    query.iter().map(|(key, value)| (*key, value.as_str())).collect()
}

fn parse_musixmatch_subtitle_body(raw: &str) -> Vec<LyricLine> {
    if let Some(decoded) = decode_musixmatch_payload(raw) {
        if let Some(lines) = parse_subtitle_json(&decoded) {
            if !lines.is_empty() {
                return lines;
            }
        }

        let lrc_lines = parse_lrc_lines(&decoded);
        if !lrc_lines.is_empty() {
            return lrc_lines;
        }
    }

    if let Some(lines) = parse_subtitle_json(raw) {
        if !lines.is_empty() {
            return lines;
        }
    }

    parse_lrc_lines(raw)
}

fn decode_musixmatch_payload(raw: &str) -> Option<String> {
    let cleaned: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    if cleaned.is_empty() {
        return None;
    }

    if !cleaned
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '='))
    {
        return None;
    }

    let decoded = BASE64_STANDARD.decode(cleaned).ok()?;
    let mut decoder = ZlibDecoder::new(&decoded[..]);
    let mut output = String::new();
    if decoder.read_to_string(&mut output).is_ok() {
        if output.trim().is_empty() {
            None
        } else {
            Some(output)
        }
    } else {
        None
    }
}

fn parse_subtitle_json(payload: &str) -> Option<Vec<LyricLine>> {
    if payload.trim().is_empty() {
        return None;
    }

    let value: Value = serde_json::from_str(payload).ok()?;

    if let Some(array) = value.as_array() {
        let lines = collect_subtitle_array(array);
        if !lines.is_empty() {
            return Some(lines);
        }
    }

    for key in ["subtitle_list", "subtitle", "lines"] {
        if let Some(array) = value.get(key).and_then(|v| v.as_array()) {
            let lines = collect_subtitle_array(array);
            if !lines.is_empty() {
                return Some(lines);
            }
        }
    }

    None
}

fn collect_subtitle_array(array: &[Value]) -> Vec<LyricLine> {
    let mut lines = Vec::new();

    for item in array {
        let entry = item
            .get("subtitle")
            .or_else(|| item.get("line"))
            .unwrap_or(item);

        let text = entry
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .trim()
            .to_string();

        if text.is_empty() || is_disclaimer(&text) {
            continue;
        }

        let timestamp_ms = entry
            .get("time")
            .or_else(|| entry.get("start_time"))
            .or_else(|| entry.get("milliseconds"))
            .and_then(|v| v.as_i64())
            .map(|value| value.max(0) as u32);

        lines.push(LyricLine {
            timestamp_ms,
            text,
        });
    }

    lines
}

fn normalize_synced_lines(mut lines: Vec<LyricLine>) -> Vec<LyricLine> {
    lines.retain(|line| line.timestamp_ms.is_some() && !line.text.trim().is_empty());
    lines.sort_by_key(|line| line.timestamp_ms.unwrap_or(u32::MAX));
    lines.dedup_by(|a, b| {
        a.timestamp_ms == b.timestamp_ms && a.text.eq_ignore_ascii_case(&b.text)
    });
    lines
}

fn parse_lrc_lines(payload: &str) -> Vec<LyricLine> {
    let mut lines = Vec::new();

    for raw_line in payload.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || is_disclaimer(trimmed) {
            continue;
        }

        if !trimmed.starts_with('[') {
            continue;
        }

        let mut tags = Vec::new();
        let mut remainder = trimmed;

        while remainder.starts_with('[') {
            if let Some(end) = remainder.find(']') {
                tags.push(remainder[1..end].to_string());
                remainder = &remainder[end + 1..];
            } else {
                break;
            }
        }

        let text = remainder.trim();
        if tags.is_empty() {
            continue;
        }

        for tag in tags {
            if let Some(timestamp) = parse_timestamp_tag(&tag) {
                if !text.is_empty() {
                    lines.push(LyricLine {
                        timestamp_ms: Some(timestamp),
                        text: text.to_string(),
                    });
                }
            }
        }
    }

    lines
}

fn parse_plain_lyrics(payload: &str) -> Vec<LyricLine> {
    let mut lines = Vec::new();

    for raw_line in payload.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || is_disclaimer(trimmed) {
            continue;
        }

        lines.push(LyricLine {
            timestamp_ms: None,
            text: trimmed.to_string(),
        });
    }

    lines
}

fn parse_timestamp_tag(tag: &str) -> Option<u32> {
    let cleaned = tag.trim();
    if cleaned.is_empty() {
        return None;
    }

    let parts: Vec<&str> = cleaned.split(':').collect();
    if parts.len() == 2 {
        let minutes = parts[0].parse::<f64>().ok()?;
        let seconds = parse_fractional_seconds(parts[1])?;
        let total = (minutes * 60.0 + seconds) * 1000.0;
        Some(total.round().max(0.0) as u32)
    } else if parts.len() == 3 {
        let hours = parts[0].parse::<f64>().ok()?;
        let minutes = parts[1].parse::<f64>().ok()?;
        let seconds = parse_fractional_seconds(parts[2])?;
        let total = (hours * 3600.0 + minutes * 60.0 + seconds) * 1000.0;
        Some(total.round().max(0.0) as u32)
    } else {
        None
    }
}

fn parse_fractional_seconds(value: &str) -> Option<f64> {
    let normalized = value.trim().replace(',', ".");
    normalized.parse::<f64>().ok()
}

fn is_disclaimer(text: &str) -> bool {
    let lowered = text.trim().to_ascii_lowercase();
    lowered.contains("this lyrics is not for commercial use") || lowered.contains("*******")
}

fn run_spotify_control_script(action_lines: &[&str]) -> Result<(), String> {
    let mut script: Vec<&str> = vec![
        "tell application \"System Events\"",
        "  set spotifyRunning to (name of processes) contains \"Spotify\"",
        "end tell",
        "if spotifyRunning is false then",
        "  return \"INACTIVE\"",
        "end if",
    ];
    script.extend_from_slice(action_lines);

    let mut command = Command::new("osascript");
    for line in &script {
        command.arg("-e").arg(line);
    }

    let output = command.output().map_err(|err| err.to_string())?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(stderr.trim().to_string());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    if stdout.trim().eq_ignore_ascii_case("inactive") {
        return Err("Spotify is not running".into());
    }

    Ok(())
}

#[tauri::command]
fn spotify_play_pause() -> Result<(), String> {
    run_spotify_control_script(&[
        "tell application \"Spotify\"",
        "  playpause",
        "end tell",
        "return \"OK\"",
    ])
}

#[tauri::command]
fn spotify_next_track() -> Result<(), String> {
    run_spotify_control_script(&[
        "tell application \"Spotify\"",
        "  next track",
        "end tell",
        "return \"OK\"",
    ])
}

#[tauri::command]
fn spotify_previous_track() -> Result<(), String> {
    run_spotify_control_script(&[
        "tell application \"Spotify\"",
        "  previous track",
        "end tell",
        "return \"OK\"",
    ])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut system = System::new_all();
    system.refresh_all();
    thread::sleep(Duration::from_millis(200));
    system.refresh_cpu();

    tauri::Builder::default()
        .manage(AppState {
            system: Mutex::new(system),
            network_baseline: Mutex::new(None),
        })
        .setup(|app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                let snapshot = {
                    let state = handle.state::<AppState>();
                    read_snapshot(&state)
                };

                if let Err(err) = handle.emit("system-metrics", snapshot.clone()) {
                    eprintln!("Failed to emit system metrics: {}", err);
                }

                thread::sleep(Duration::from_secs(5));
            });
            Ok(())
        })
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            greet,
            get_dashboard_snapshot,
            get_now_playing,
            get_synced_lyrics,
            spotify_play_pause,
            spotify_next_track,
            spotify_previous_track,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
