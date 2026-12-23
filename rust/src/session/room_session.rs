use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use tokio::sync::watch;

use crate::domain::{
    ConnectionPath, DevEvent, DevMetric, Device, DeviceConnectionState, HostedPairingDetails,
    JoinMethod, JoinRequest, LocalPairingDetails, QrPairingPayload, RoomSession, StartStreamResult,
    StreamStatus,
};

const MAX_SESSION_EVENTS: usize = 200;

/// One signaling connection to the desktop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SignalRoute {
    Online,
    Lan(u64),
}

#[derive(Debug)]
pub struct SessionStore {
    session: RoomSession,
    pairing_payload: Option<QrPairingPayload>,
    device_changes: watch::Sender<()>,
    /// Receivers try LAN and online together and close the spare, so only the connection a
    /// device last joined through may speak for it.
    routes: HashMap<String, SignalRoute>,
}

impl Default for SessionStore {
    fn default() -> Self {
        Self {
            session: empty_session(),
            pairing_payload: None,
            device_changes: watch::Sender::new(()),
            routes: HashMap::new(),
        }
    }
}

impl SessionStore {
    pub fn snapshot(&self) -> RoomSession {
        self.session.clone()
    }

    /// Wakes signaling as soon as any device changes, instead of on a polling tick.
    pub fn device_changes(&self) -> watch::Receiver<()> {
        self.device_changes.subscribe()
    }

    pub fn join_through(&mut self, device_id: &str, route: SignalRoute) {
        self.routes.insert(device_id.to_string(), route);
    }

    pub fn speaks_for(&self, device_id: &str, route: SignalRoute) -> bool {
        self.routes.get(device_id) == Some(&route)
    }

    pub fn start_stream(
        &mut self,
        host: String,
        port: u16,
        hosted: Option<HostedPairingDetails>,
    ) -> Result<StartStreamResult, String> {
        let room_id = format!("room-{}", uuid::Uuid::new_v4());
        let token = uuid::Uuid::new_v4().to_string();

        self.routes.clear();
        self.session = RoomSession {
            status: StreamStatus::Running,
            room_id: Some(room_id.clone()),
            token: Some(token.clone()),
            host: Some(host.clone()),
            port: Some(port),
            lan_discovery_enabled: false,
            devices: Vec::new(),
            metrics: vec![metric("setup", 0, "ms")],
            events: vec![event("info", "Stream started")],
        };

        let qr_payload = QrPairingPayload {
            version: 1,
            local: LocalPairingDetails { host, port },
            hosted,
        };
        self.pairing_payload = Some(qr_payload.clone());

        Ok(StartStreamResult {
            session: self.snapshot(),
            qr_payload,
        })
    }

    pub fn stop_stream(&mut self) -> RoomSession {
        self.session = empty_session();
        self.pairing_payload = None;
        self.device_changes.send_replace(());
        self.snapshot()
    }

    pub fn active_pairing_payload(&self) -> Result<QrPairingPayload, String> {
        self.pairing_payload
            .clone()
            .ok_or_else(|| "Start stream before pairing.".to_string())
    }

    pub fn set_lan_discovery(&mut self, enabled: bool) -> Result<RoomSession, String> {
        if !matches!(self.session.status, StreamStatus::Running) {
            return Err("Start stream before enabling LAN discovery.".to_string());
        }

        self.session.lan_discovery_enabled = enabled;
        self.session.events.push(event(
            "info",
            if enabled {
                "LAN discovery enabled"
            } else {
                "LAN discovery disabled"
            },
        ));

        Ok(self.snapshot())
    }

    pub fn device_state(&self, device_id: &str) -> Option<DeviceConnectionState> {
        self.session
            .devices
            .iter()
            .find(|device| device.device_id == device_id)
            .map(|device| device.state.clone())
    }

    pub fn submit_join_request(&mut self, request: JoinRequest) -> Result<RoomSession, String> {
        if !self.is_valid_join(&request) {
            return Err("Join request does not match the active stream.".to_string());
        }

        if self.session.devices.iter().any(|device| {
            device.device_id == request.device_id && device.state == DeviceConnectionState::Denied
        }) {
            return Err("Device is blocked until the desktop unblocks it.".to_string());
        }

        if let Some(state) = self.device_state(&request.device_id) {
            let keeps_audio =
                state == DeviceConnectionState::Connected && request.resume == Some(true);
            if state != DeviceConnectionState::Pending && !keeps_audio {
                self.update_device(&request.device_id, |device| {
                    device.device_name = receiver_name(request.device_name);
                    device.join_method = request.method;
                    device.state = DeviceConnectionState::Connecting;
                    device.connected_at = None;
                    device.web_rtc_state = "connecting".to_string();
                    device.ice_state = "checking".to_string();
                    device.connection_path = None;
                });
                self.push_limited_event("info", "Device reconnecting");
            }
            return Ok(self.snapshot());
        }

        self.session.devices.push(Device {
            device_id: request.device_id,
            device_name: receiver_name(request.device_name),
            label: None,
            state: DeviceConnectionState::Pending,
            join_method: request.method,
            connected_at: None,
            web_rtc_state: "waiting".to_string(),
            ice_state: "waiting".to_string(),
            connection_path: None,
        });
        self.device_changes.send_replace(());
        self.session
            .events
            .push(event("info", "Join request received"));

        Ok(self.snapshot())
    }

    pub fn add_dev_join_request(
        &mut self,
        device_name: String,
        method: JoinMethod,
    ) -> Result<RoomSession, String> {
        self.submit_join_request(JoinRequest {
            device_id: format!("dev-{}", now_string()),
            device_name,
            method,
            resume: None,
        })
    }

    pub fn allow_device(&mut self, device_id: String) -> RoomSession {
        self.update_device(&device_id, |device| {
            device.state = DeviceConnectionState::Connecting;
            device.connected_at = Some(now_string());
            device.web_rtc_state = "connecting".to_string();
            device.ice_state = "checking".to_string();
            device.connection_path = None;
        });
        self.session.events.push(event("info", "Device allowed"));
        self.snapshot()
    }

    pub fn deny_device(&mut self, device_id: String) -> RoomSession {
        self.update_device(&device_id, |device| {
            device.state = DeviceConnectionState::Denied;
            device.web_rtc_state = "closed".to_string();
            device.ice_state = "closed".to_string();
            device.connection_path = None;
        });
        self.session.events.push(event("warn", "Device denied"));
        self.snapshot()
    }

    /// Media connected. Only the desktop's approval may move a device out of pending or denied.
    pub fn mark_device_connected(&mut self, device_id: &str) -> RoomSession {
        if self.device_state(device_id) == Some(DeviceConnectionState::Connecting) {
            self.update_device(device_id, |device| {
                device.state = DeviceConnectionState::Connected;
                device.connected_at = Some(now_string());
                device.web_rtc_state = "connected".to_string();
                device.ice_state = "connected".to_string();
            });
            self.push_limited_event("info", "Device connected");
        }
        self.snapshot()
    }

    /// A dropped connection keeps an earlier approval, and never creates one.
    pub fn mark_device_disconnected(&mut self, device_id: &str) -> RoomSession {
        match self.device_state(device_id) {
            Some(DeviceConnectionState::Pending) => {
                self.forget_device(device_id);
                self.push_limited_event("info", "Join request withdrawn");
            }
            Some(DeviceConnectionState::Connecting | DeviceConnectionState::Connected) => {
                self.update_device(device_id, |device| {
                    device.state = DeviceConnectionState::Disconnected;
                    device.connected_at = None;
                    device.web_rtc_state = "closed".to_string();
                    device.ice_state = "closed".to_string();
                    device.connection_path = None;
                });
                self.push_limited_event("warn", "Device connection lost");
            }
            _ => {}
        }
        self.snapshot()
    }

    pub fn set_device_connection_path(
        &mut self,
        device_id: &str,
        connection_path: ConnectionPath,
    ) -> RoomSession {
        self.update_device(device_id, |device| {
            device.connection_path = Some(connection_path);
        });
        self.snapshot()
    }

    pub fn unblock_device(&mut self, device_id: String) -> RoomSession {
        self.forget_device(&device_id);
        self.session.events.push(event("info", "Device unblocked"));
        self.snapshot()
    }

    pub fn disconnect_device(&mut self, device_id: String) -> RoomSession {
        self.forget_device(&device_id);
        self.session
            .events
            .push(event("info", "Device disconnected and forgotten"));
        self.snapshot()
    }

    pub fn update_device_name(&mut self, device_id: String, name: String) -> RoomSession {
        let cleaned = receiver_name(name);
        let mut changed = false;
        self.update_device(&device_id, |device| {
            if device.device_name != cleaned {
                device.device_name = cleaned.clone();
                changed = true;
            }
        });
        if changed {
            self.session
                .events
                .push(event("info", "Receiver name updated"));
        }
        self.snapshot()
    }

    pub fn push_event(&mut self, level: &str, message: &str) -> RoomSession {
        self.push_limited_event(level, message);
        self.snapshot()
    }

    pub fn clear_events(&mut self) -> RoomSession {
        self.session.events.clear();
        self.push_limited_event("info", "Monitor logs cleared");
        self.snapshot()
    }

    fn is_valid_join(&self, request: &JoinRequest) -> bool {
        !request.device_id.trim().is_empty()
            && !request.device_name.trim().is_empty()
            && matches!(self.session.status, StreamStatus::Running)
    }

    fn forget_device(&mut self, device_id: &str) {
        self.session
            .devices
            .retain(|device| device.device_id != device_id);
        self.device_changes.send_replace(());
    }

    fn update_device<F>(&mut self, device_id: &str, update: F)
    where
        F: FnOnce(&mut Device),
    {
        if let Some(device) = self
            .session
            .devices
            .iter_mut()
            .find(|device| device.device_id == device_id)
        {
            update(device);
            self.device_changes.send_replace(());
        }
    }

    fn push_limited_event(&mut self, level: &str, message: &str) {
        self.session.events.push(event(level, message));
        if self.session.events.len() > MAX_SESSION_EVENTS {
            let remove_count = self.session.events.len() - MAX_SESSION_EVENTS;
            self.session.events.drain(0..remove_count);
        }
    }
}

fn empty_session() -> RoomSession {
    RoomSession {
        status: StreamStatus::Idle,
        room_id: None,
        token: None,
        host: None,
        port: None,
        lan_discovery_enabled: false,
        devices: Vec::new(),
        metrics: Vec::new(),
        events: Vec::new(),
    }
}

fn now_string() -> String {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().to_string())
        .unwrap_or_else(|_| "0".to_string())
}

fn metric(label: &str, value: u32, unit: &str) -> DevMetric {
    DevMetric {
        id: format!("metric-{}", now_string()),
        label: label.to_string(),
        value,
        unit: unit.to_string(),
        created_at: now_string(),
    }
}

fn event(level: &str, message: &str) -> DevEvent {
    DevEvent {
        id: format!("event-{}", now_string()),
        level: level.to_string(),
        message: message.to_string(),
        created_at: now_string(),
    }
}

fn receiver_name(name: String) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return "Unnamed receiver".to_string();
    }

    trimmed.chars().take(40).collect()
}

#[cfg(test)]
mod tests {
    use super::{SessionStore, SignalRoute};
    use crate::domain::{DeviceConnectionState, JoinMethod, JoinRequest};

    fn store_with_request() -> (SessionStore, JoinRequest) {
        let mut store = SessionStore::default();
        store
            .start_stream("127.0.0.1".to_string(), 13_370, None)
            .expect("Stream should start");
        let request = JoinRequest {
            device_id: "phone-1".to_string(),
            device_name: "Noel phone".to_string(),
            method: JoinMethod::Qr,
            resume: None,
        };
        store
            .submit_join_request(request.clone())
            .expect("Join should wait for approval");
        (store, request)
    }

    fn rejoin(store: &mut SessionStore, request: JoinRequest) -> Option<DeviceConnectionState> {
        let device_id = request.device_id.clone();
        store
            .submit_join_request(request)
            .expect("A known device may ask again");
        store.device_state(&device_id)
    }

    #[test]
    fn approved_device_reconnects_without_asking_again() {
        let (mut store, request) = store_with_request();
        store.allow_device(request.device_id.clone());
        store.mark_device_connected(&request.device_id);
        store.mark_device_disconnected(&request.device_id);
        assert_eq!(
            rejoin(&mut store, request),
            Some(DeviceConnectionState::Connecting)
        );
    }

    #[test]
    fn unapproved_device_cannot_gain_approval_by_dropping_and_rejoining() {
        let (mut store, request) = store_with_request();
        store.mark_device_disconnected(&request.device_id);
        assert_eq!(
            rejoin(&mut store, request),
            Some(DeviceConnectionState::Pending)
        );
    }

    #[test]
    fn closing_a_spare_connection_cannot_speak_for_a_device_that_joined_another_way() {
        let (mut store, request) = store_with_request();
        store.join_through(&request.device_id, SignalRoute::Online);
        store.join_through(&request.device_id, SignalRoute::Lan(1));
        assert!(!store.speaks_for(&request.device_id, SignalRoute::Online));
        assert!(!store.speaks_for(&request.device_id, SignalRoute::Lan(2)));
        assert!(store.speaks_for(&request.device_id, SignalRoute::Lan(1)));
    }

    #[test]
    fn denied_device_stays_blocked_after_its_connection_drops() {
        let (mut store, request) = store_with_request();
        store.deny_device(request.device_id.clone());
        store.mark_device_disconnected(&request.device_id);
        assert!(store.submit_join_request(request).is_err());
    }

    #[test]
    fn only_an_approved_device_can_become_connected() {
        let (mut store, request) = store_with_request();
        store.mark_device_connected(&request.device_id);
        assert_eq!(
            store.device_state(&request.device_id),
            Some(DeviceConnectionState::Pending)
        );
    }

    #[test]
    fn connected_device_keeps_its_audio_only_when_it_says_it_still_plays() {
        let (mut store, mut request) = store_with_request();
        store.allow_device(request.device_id.clone());
        store.mark_device_connected(&request.device_id);
        request.resume = Some(true);
        assert_eq!(
            rejoin(&mut store, request.clone()),
            Some(DeviceConnectionState::Connected)
        );
        request.resume = None;
        assert_eq!(
            rejoin(&mut store, request),
            Some(DeviceConnectionState::Connecting)
        );
    }
}
