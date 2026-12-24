use serde::{Deserialize, Serialize};
use specta::Type;

use super::{DeviceConnectionState, JoinRequest, RoomSession};

#[derive(Clone, Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct IceCandidateMessage {
    pub device_id: String,
    pub candidate: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SessionDescriptionMessage {
    pub device_id: String,
    pub sdp: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct StreamProfilerSample {
    pub version: u8,
    pub source: String,
    pub kind: String,
    pub created_at_ms: f64,
    pub connection_id: String,
    pub device_id: String,
    pub room_id: String,
    pub sample_index: u32,
    pub latency_ms: Option<f64>,
    #[serde(default)]
    pub round_trip_ms: Option<f64>,
    pub jitter_ms: Option<f64>,
    pub buffer_ms: Option<f64>,
    pub packet_loss_percent: Option<f64>,
    pub packets_received: Option<u32>,
    pub packets_lost: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize, Type)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SignalClientMessage {
    JoinRequest {
        request: JoinRequest,
    },
    ReceiverReady {
        device_id: String,
    },
    Offer {
        description: SessionDescriptionMessage,
    },
    Answer {
        description: SessionDescriptionMessage,
    },
    IceCandidate {
        candidate: IceCandidateMessage,
    },
    ClockSyncRequest {
        request_id: String,
        client_sent_at_ms: f64,
    },
    UpdateReceiverName {
        device_id: String,
        name: String,
    },
    ProfilerSample {
        sample: StreamProfilerSample,
        /// Asks for `ReceiverDelay`. Android 0.5 drops its audio on a message it does not know.
        #[specta(optional)]
        wants_delay: Option<bool>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, Type)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SignalServerMessage {
    ApprovalWaiting {
        device_id: String,
        session: RoomSession,
    },
    JoinRejected {
        reason: String,
    },
    PermissionChanged {
        device_id: String,
        state: DeviceConnectionState,
        session: RoomSession,
    },
    WebRtcReady {
        device_id: String,
    },
    HostOffer {
        description: SessionDescriptionMessage,
    },
    HostIceCandidate {
        candidate: IceCandidateMessage,
    },
    AudioReady {
        device_id: String,
    },
    HostState {
        session: RoomSession,
    },
    ClockSyncResponse {
        request_id: String,
        client_sent_at_ms: f64,
        server_received_at_ms: f64,
        server_sent_at_ms: f64,
    },
    PlaybackSchedule {
        play_at_server_ms: f64,
        jitter_buffer_target_ms: u16,
    },
    /// Only the desktop can time the network for a native receiver.
    ReceiverDelay {
        latency_ms: f64,
    },
    SignalAck {
        message: String,
    },
    Error {
        message: String,
    },
}
