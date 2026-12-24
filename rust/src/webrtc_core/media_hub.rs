use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};

use tokio::sync::{mpsc, Mutex};
use webrtc::api::media_engine::MIME_TYPE_OPUS;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;

use crate::audio::frame::SAMPLE_RATE;
use crate::audio::timing::AudioTiming;
use crate::domain::{IceCandidateMessage, RoomSession, SessionDescriptionMessage};
use crate::session::SessionStore;

mod audio_loop;
mod connection;
#[cfg(test)]
mod latency_probe;
mod status;

pub type SharedMediaHub = Arc<MediaHub>;

#[derive(Debug)]
pub struct MediaHub {
    track: Arc<TrackLocalStaticSample>,
    peers: Mutex<HashMap<String, Arc<MediaPeer>>>,
    audio_counters: Arc<AudioCounters>,
    capture_thread: StdMutex<Option<std::thread::JoinHandle<()>>>,
    audio_task: StdMutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    session: Option<crate::signaling::SharedSession>,
    app: Option<tauri::AppHandle>,
}

#[derive(Debug, Default)]
struct AudioCounters {
    frames_received: std::sync::atomic::AtomicU64,
    frames_encoded: std::sync::atomic::AtomicU64,
    samples_written: std::sync::atomic::AtomicU64,
    write_errors: std::sync::atomic::AtomicU64,
    stale_frames_dropped: std::sync::atomic::AtomicU64,
    capture_timing: AudioTiming,
    queue_timing: AudioTiming,
    encode_timing: AudioTiming,
    write_timing: AudioTiming,
}

#[derive(Debug)]
struct MediaPeer {
    connection: Arc<RTCPeerConnection>,
    remote_signal: Mutex<RemoteSignalState>,
}

#[derive(Debug, Default)]
struct RemoteSignalState {
    remote_description_ready: bool,
    pending_candidates: Vec<RTCIceCandidateInit>,
}

impl MediaHub {
    pub fn start(
        session: Option<crate::signaling::SharedSession>,
        app: Option<tauri::AppHandle>,
    ) -> Result<SharedMediaHub, String> {
        crate::crypto::initialize()?;
        let track = Arc::new(TrackLocalStaticSample::new(
            RTCRtpCodecCapability {
                mime_type: MIME_TYPE_OPUS.to_string(),
                clock_rate: SAMPLE_RATE,
                channels: 2,
                sdp_fmtp_line:
                    "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=128000"
                        .to_string(),
                rtcp_feedback: Vec::new(),
            },
            "eko-system-audio".to_string(),
            "eko-stream".to_string(),
        ));
        let hub = Arc::new(Self {
            track,
            peers: Mutex::new(HashMap::new()),
            audio_counters: Arc::new(AudioCounters::default()),
            capture_thread: StdMutex::new(None),
            audio_task: StdMutex::new(None),
            session,
            app,
        });

        audio_loop::start(&hub)?;
        Ok(hub)
    }

    pub async fn stop(&self) {
        self.stop_audio_tasks();
        // Closing runs state handlers that need this lock, so release it first.
        let peers = std::mem::take(&mut *self.peers.lock().await);
        for peer in peers.values() {
            let _ = peer.connection.close().await;
        }
    }

    /// Candidates arrive on `signals` as ICE finds them.
    pub async fn create_sender_offer(
        self: &Arc<Self>,
        device_id: &str,
        ice_servers: &[RTCIceServer],
        signals: mpsc::UnboundedSender<IceCandidateMessage>,
    ) -> Result<SessionDescriptionMessage, String> {
        self.close_peer(device_id).await;
        log::info!(
            "Creating WebRTC sender for device {device_id}; TURN servers={}",
            ice_servers.len()
        );
        let peer = connection::new_peer(ice_servers).await?;
        let candidate_device_id = device_id.to_string();
        peer.on_ice_candidate(Box::new(move |candidate| {
            let signals = signals.clone();
            let device_id = candidate_device_id.clone();
            Box::pin(async move {
                let Some(candidate) = candidate else {
                    return;
                };
                log::info!(
                    "Local ICE candidate for device {device_id}: type={} port={} protocol={}",
                    candidate.typ,
                    candidate.port,
                    candidate.protocol
                );
                if let Ok(json) = candidate.to_json() {
                    let _ = signals.send(IceCandidateMessage {
                        device_id,
                        candidate: serde_json::to_string(&json).unwrap_or_default(),
                    });
                }
            })
        }));
        let sender = peer
            .add_track(Arc::clone(&self.track) as Arc<dyn TrackLocal + Send + Sync>)
            .await
            .map_err(|error| error.to_string())?;
        // webrtc-rs only handles receiver reports that something reads. This ends with the peer.
        tauri::async_runtime::spawn(async move { while sender.read_rtcp().await.is_ok() {} });
        connection::watch_peer(self, &peer, device_id);

        let offer = peer
            .create_offer(None)
            .await
            .map_err(|error| error.to_string())?;
        self.peers.lock().await.insert(
            device_id.to_string(),
            Arc::new(MediaPeer {
                connection: Arc::clone(&peer),
                remote_signal: Mutex::new(RemoteSignalState::default()),
            }),
        );
        peer.set_local_description(offer.clone())
            .await
            .map_err(|error| error.to_string())?;

        Ok(SessionDescriptionMessage {
            device_id: device_id.to_string(),
            sdp: offer.sdp,
        })
    }

    pub async fn accept_answer(
        &self,
        description: SessionDescriptionMessage,
    ) -> Result<(), String> {
        let peer = self
            .peers
            .lock()
            .await
            .get(&description.device_id)
            .cloned()
            .ok_or_else(|| "No WebRTC peer for this device.".to_string())?;
        let answer =
            RTCSessionDescription::answer(description.sdp).map_err(|error| error.to_string())?;
        log::info!(
            "Setting remote description for device {} (sdp type=answer)",
            description.device_id
        );
        peer.connection
            .set_remote_description(answer)
            .await
            .map_err(|error| error.to_string())?;
        let pending_candidates = {
            let mut signal = peer.remote_signal.lock().await;
            signal.remote_description_ready = true;
            std::mem::take(&mut signal.pending_candidates)
        };
        for candidate in pending_candidates {
            peer.connection
                .add_ice_candidate(candidate)
                .await
                .map_err(|error| error.to_string())?;
        }
        log::info!(
            "Remote description set successfully for device {}",
            description.device_id
        );
        Ok(())
    }

    pub async fn add_ice_candidate(&self, candidate: IceCandidateMessage) -> Result<(), String> {
        let peer = self
            .peers
            .lock()
            .await
            .get(&candidate.device_id)
            .cloned()
            .ok_or_else(|| "No WebRTC peer for this device.".to_string())?;
        let parsed = serde_json::from_str::<RTCIceCandidateInit>(&candidate.candidate)
            .map_err(|error| error.to_string())?;
        log::info!(
            "Remote ICE candidate received for device {}: {}",
            candidate.device_id,
            connection::describe_ice_candidate(&parsed),
        );
        {
            let mut signal = peer.remote_signal.lock().await;
            if !signal.remote_description_ready {
                signal.pending_candidates.push(parsed);
                log::debug!(
                    "Queued ICE candidate for {} until its answer is ready",
                    candidate.device_id
                );
                return Ok(());
            }
        }
        peer.connection
            .add_ice_candidate(parsed)
            .await
            .map_err(|error| error.to_string())
    }

    pub async fn close_peer(&self, device_id: &str) {
        let peer = self.peers.lock().await.remove(device_id);
        if let Some(peer) = peer {
            let _ = peer.connection.close().await;
        }
    }

    /// True while this device still has a media path that ICE has not given up on.
    pub async fn has_live_peer(&self, device_id: &str) -> bool {
        self.peers.lock().await.get(device_id).is_some_and(|peer| {
            matches!(
                peer.connection.connection_state(),
                RTCPeerConnectionState::Connected | RTCPeerConnectionState::Disconnected
            )
        })
    }

    async fn peer_connected(&self, device_id: &str, connection: &Arc<RTCPeerConnection>) {
        if self.owns(device_id, connection).await {
            self.update_session(|store| store.mark_device_connected(device_id));
        }
    }

    async fn peer_lost(&self, device_id: &str, connection: &Arc<RTCPeerConnection>) {
        if !self.owns(device_id, connection).await {
            return;
        }
        self.peers.lock().await.remove(device_id);
        self.update_session(|store| store.mark_device_disconnected(device_id));
        // Closing reports another state change, which waits for the handler that called us.
        let connection = Arc::clone(connection);
        tauri::async_runtime::spawn(async move {
            let _ = connection.close().await;
        });
    }

    /// A replaced peer can still report states that must not touch its successor.
    async fn owns(&self, device_id: &str, connection: &Arc<RTCPeerConnection>) -> bool {
        self.peers
            .lock()
            .await
            .get(device_id)
            .is_some_and(|peer| Arc::ptr_eq(&peer.connection, connection))
    }

    fn update_session(&self, update: impl FnOnce(&mut SessionStore) -> RoomSession) {
        let (Some(session), Some(app)) = (&self.session, &self.app) else {
            return;
        };
        match session.lock() {
            Ok(mut store) => crate::signaling::emit_room_session(app, update(&mut store)),
            Err(error) => log::warn!("Could not update the device state: {error}"),
        }
    }

    pub async fn round_trip_ms(&self, device_id: &str) -> Option<f64> {
        let peer = self.peers.lock().await.get(device_id).cloned()?;
        crate::webrtc_core::reports::round_trip_ms(&peer.connection).await
    }

    fn stop_audio_tasks(&self) {
        if let Some(task) = self
            .audio_task
            .lock()
            .map(|mut task| task.take())
            .ok()
            .flatten()
        {
            task.abort();
        }
        if let Some(thread) = self
            .capture_thread
            .lock()
            .map(|mut thread| thread.take())
            .ok()
            .flatten()
        {
            if thread.join().is_err() {
                log::warn!("Linux audio capture thread did not exit cleanly");
            }
        }
    }
}

impl Drop for MediaHub {
    fn drop(&mut self) {
        self.stop_audio_tasks();
    }
}
