use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use specta::Type;

use crate::session::SessionStore;
use crate::webrtc_core::media_hub::SharedMediaHub;

mod hosted_client;
mod hosted_room;
pub use hosted_client::HostedSignaling;
pub use hosted_room::HostedRoom;
mod receiver;
mod local_server;
pub use local_server::SignalingServer;

pub type SharedSession = Arc<Mutex<SessionStore>>;
pub const ROOM_SESSION_EVENT: &str = "room-session-updated";
pub const PAIRING_PORT: u16 = 13370;

const LOG_DEDUP_WINDOW_MS: u64 = 5_000;

/// What every signaling path needs to act on a receiver's behalf.
#[derive(Clone)]
struct HostContext {
    session: SharedSession,
    media: SharedMediaHub,
    app: tauri::AppHandle,
}

fn log_dedup(key: &str) -> bool {
    use std::sync::OnceLock;
    static LAST_LOGS: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    let map = LAST_LOGS.get_or_init(|| Mutex::new(HashMap::new()));
    let Ok(mut guard) = map.lock() else {
        return true;
    };
    let now = Instant::now();
    let window = Duration::from_millis(LOG_DEDUP_WINDOW_MS);
    let should_log = guard
        .get(key)
        .map(|t| now.duration_since(*t) > window)
        .unwrap_or(true);
    if should_log {
        guard.insert(key.to_string(), now);
    }
    should_log
}

#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SignalingProofStatus {
    pub transport: String,
    pub library_ready: bool,
    pub note: String,
}

pub fn proof_status() -> SignalingProofStatus {
    SignalingProofStatus {
        transport: "WebSocket".to_string(),
        library_ready: true,
        note: "tokio-tungstenite runs the LAN approval and WebRTC signaling server.".to_string(),
    }
}

fn push_session_event(session: &SharedSession, app: &tauri::AppHandle, level: &str, message: &str) {
    if let Ok(mut store) = session.lock() {
        let session = store.push_event(level, message);
        emit_room_session(app, session);
    }
}

pub fn emit_room_session(app: &tauri::AppHandle, session: crate::domain::RoomSession) {
    use tauri::Emitter;

    if let Err(error) = app.emit(ROOM_SESSION_EVENT, session) {
        log::warn!("Room session event failed: {error}");
    }
}

fn unix_time_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64() * 1_000.0)
        .unwrap_or(0.0)
}
