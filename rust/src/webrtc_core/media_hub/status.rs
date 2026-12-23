use serde::Serialize;

use super::MediaHub;
use crate::audio::timing::TimingSnapshot;
use crate::webrtc_core::candidate_path::{connection_path_for, selected_candidate_path};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaPeerOperatorStatus {
    pub device_id: String,
    pub peer_connection_state: String,
    pub ice_connection_state: String,
    pub outbound_audio_packets: u64,
    pub outbound_audio_bytes: u64,
    pub selected_candidate_type: Option<String>,
    pub selected_remote_candidate_type: Option<String>,
    pub selected_connection_path: Option<crate::domain::ConnectionPath>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaOperatorStatus {
    pub audio_task_running: bool,
    pub audio_frames_received: u64,
    pub audio_frames_encoded: u64,
    pub audio_samples_written: u64,
    pub audio_write_errors: u64,
    pub peers: Vec<MediaPeerOperatorStatus>,
    pub stale_frames_dropped: u64,
    pub capture_timing: TimingSnapshot,
    pub queue_timing: TimingSnapshot,
    pub encode_timing: TimingSnapshot,
    pub write_timing: TimingSnapshot,
}

impl MediaHub {
    pub async fn operator_status(&self) -> MediaOperatorStatus {
        use std::sync::atomic::Ordering;

        let peers = self.peers.lock().await.clone();
        let mut peer_statuses = Vec::with_capacity(peers.len());

        for (device_id, peer) in peers {
            let stats = peer.connection.get_stats().await;
            let mut outbound_audio_packets = 0_u64;
            let mut outbound_audio_bytes = 0_u64;

            for report in stats.reports.values() {
                match report {
                    webrtc::stats::StatsReportType::OutboundRTP(outbound)
                        if outbound.kind == "audio" =>
                    {
                        outbound_audio_packets =
                            outbound_audio_packets.saturating_add(outbound.packets_sent);
                        outbound_audio_bytes =
                            outbound_audio_bytes.saturating_add(outbound.bytes_sent);
                    }
                    _ => {}
                }
            }

            let selected_path = selected_candidate_path(&peer.connection).await;
            let selected_candidate_type = selected_path
                .as_ref()
                .map(|path| path.local_candidate_type.clone());
            let selected_remote_candidate_type = selected_path
                .as_ref()
                .map(|path| path.remote_candidate_type.clone());
            let selected_connection_path = selected_path.as_ref().and_then(connection_path_for);

            peer_statuses.push(MediaPeerOperatorStatus {
                device_id,
                peer_connection_state: format!("{:?}", peer.connection.connection_state())
                    .to_ascii_lowercase(),
                ice_connection_state: format!("{:?}", peer.connection.ice_connection_state())
                    .to_ascii_lowercase(),
                outbound_audio_packets,
                outbound_audio_bytes,
                selected_candidate_type,
                selected_remote_candidate_type,
                selected_connection_path,
            });
        }

        let audio_task_running = self
            .audio_task
            .lock()
            .map(|task| task.is_some())
            .unwrap_or(false);

        MediaOperatorStatus {
            audio_task_running,
            audio_frames_received: self.audio_counters.frames_received.load(Ordering::Relaxed),
            audio_frames_encoded: self.audio_counters.frames_encoded.load(Ordering::Relaxed),
            audio_samples_written: self.audio_counters.samples_written.load(Ordering::Relaxed),
            audio_write_errors: self.audio_counters.write_errors.load(Ordering::Relaxed),
            peers: peer_statuses,
            stale_frames_dropped: self.audio_counters.stale_frames_dropped.load(Ordering::Relaxed),
            capture_timing: self.audio_counters.capture_timing.snapshot(),
            queue_timing: self.audio_counters.queue_timing.snapshot(),
            encode_timing: self.audio_counters.encode_timing.snapshot(),
            write_timing: self.audio_counters.write_timing.snapshot(),
        }
    }
}
