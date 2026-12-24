use std::sync::Arc;
use std::time::{Duration, Instant};

use opus::{Channels, Decoder};
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, watch};
use webrtc::api::media_engine::MediaEngine;
use webrtc::api::setting_engine::SettingEngine;
use webrtc::api::APIBuilder;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_connection_state::RTCIceConnectionState;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::track::track_remote::TrackRemote;

use super::local_candidate_queue::LocalCandidateQueue;
use super::playback::{is_paused, NativeAudioPlayer};
use super::quality::AndroidProfiler;
use super::EVENT_NAME;
use crate::domain::{
    IceCandidateMessage, NativeReceiverEvent, SessionDescriptionMessage, SignalClientMessage,
};
use crate::webrtc_core::candidate_path::log_selected_candidate;
use crate::webrtc_core::reports::report_registry;

const DECODED_SAMPLES: usize = 960 * 2;
const WAVEFORM_INTERVAL: Duration = Duration::from_millis(100);
/// Silence on the network path becomes "disconnected", then "failed" after a further wait. The
/// defaults add up to 30 seconds without audio before anything reconnects.
const DISCONNECTED_AFTER: Duration = Duration::from_secs(3);
const FAILED_AFTER: Duration = Duration::from_secs(5);
const KEEPALIVE: Duration = Duration::from_secs(1);
/// The desktop sends audio, silence included, as soon as the path works. Without any by then, the
/// last encryption message got lost, and webrtc-rs never repeats it.
const FIRST_AUDIO_WAIT: Duration = Duration::from_secs(4);

/// What has become of the audio that one desktop offer started.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Audio {
    Connecting,
    Live,
    Lost,
    NoPath,
    NoOutput,
}

/// Plays the audio of one offer. A new offer needs a new peer.
pub(super) struct ReceiverPeer {
    connection: Arc<RTCPeerConnection>,
    audio: watch::Receiver<Audio>,
}

impl ReceiverPeer {
    pub(super) async fn answer(
        app: &AppHandle,
        device_id: &str,
        sender: &mpsc::UnboundedSender<SignalClientMessage>,
        offer: String,
    ) -> Result<Self, String> {
        let connection = new_connection().await?;
        let (report, audio) = watch::channel(Audio::Connecting);
        let report = Arc::new(report);
        let candidates = Arc::new(LocalCandidateQueue::default());
        send_candidates(&connection, device_id, sender, &candidates);
        watch_path(&connection, &report);
        play_tracks(&connection, app, device_id, sender, &report);
        let peer = Self { connection, audio };

        let offer = RTCSessionDescription::offer(offer).map_err(|error| error.to_string())?;
        peer.connection.set_remote_description(offer).await.map_err(|error| error.to_string())?;
        let answer = peer.connection.create_answer(None).await.map_err(|error| error.to_string())?;
        peer.connection.set_local_description(answer.clone()).await.map_err(|error| error.to_string())?;
        sender
            .send(SignalClientMessage::Answer {
                description: SessionDescriptionMessage { device_id: device_id.to_string(), sdp: answer.sdp },
            })
            .map_err(|error| error.to_string())?;
        candidates.flush_after_answer(sender).await;
        Ok(peer)
    }

    pub(super) async fn add_host_candidate(&self, candidate: &IceCandidateMessage) -> Result<(), String> {
        let candidate = serde_json::from_str::<RTCIceCandidateInit>(&candidate.candidate)
            .map_err(|error| error.to_string())?;
        self.connection.add_ice_candidate(candidate).await.map_err(|error| error.to_string())
    }

    pub(super) fn is_live(&self) -> bool {
        *self.audio.borrow() == Audio::Live
    }

    pub(super) async fn next_change(&mut self) -> Audio {
        match self.audio.changed().await {
            Ok(()) => *self.audio.borrow_and_update(),
            Err(_) => Audio::Lost,
        }
    }
}

impl Drop for ReceiverPeer {
    fn drop(&mut self) {
        let connection = Arc::clone(&self.connection);
        tauri::async_runtime::spawn(async move {
            let _ = connection.close().await;
        });
    }
}

async fn new_connection() -> Result<Arc<RTCPeerConnection>, String> {
    let mut media_engine = MediaEngine::default();
    media_engine.register_default_codecs().map_err(|error| error.to_string())?;
    let mut settings = SettingEngine::default();
    settings.set_ice_timeouts(Some(DISCONNECTED_AFTER), Some(FAILED_AFTER), Some(KEEPALIVE));
    let configuration = RTCConfiguration {
        ice_servers: vec![RTCIceServer {
            urls: vec![
                "stun:stun.cloudflare.com:3478".to_string(),
                "stun:stun.cloudflare.com:53".to_string(),
            ],
            ..Default::default()
        }],
        ..Default::default()
    };
    APIBuilder::new()
        .with_media_engine(media_engine)
        .with_setting_engine(settings)
        .with_interceptor_registry(report_registry())
        .build()
        .new_peer_connection(configuration)
        .await
        .map(Arc::new)
        .map_err(|error| error.to_string())
}

fn send_candidates(
    connection: &RTCPeerConnection,
    device_id: &str,
    sender: &mpsc::UnboundedSender<SignalClientMessage>,
    queue: &Arc<LocalCandidateQueue>,
) {
    let (device_id, sender, queue) = (device_id.to_string(), sender.clone(), Arc::clone(queue));
    connection.on_ice_candidate(Box::new(move |candidate| {
        let (device_id, sender, queue) = (device_id.clone(), sender.clone(), Arc::clone(&queue));
        Box::pin(async move {
            let Some(candidate) = candidate.and_then(|candidate| candidate.to_json().ok()) else {
                return;
            };
            if let Ok(candidate) = serde_json::to_string(&candidate) {
                queue.send_or_queue(&sender, IceCandidateMessage { device_id, candidate }).await;
            }
        })
    }));
}

/// The handler holds a weak reference: a strong one would keep every closed peer alive.
fn watch_path(connection: &Arc<RTCPeerConnection>, report: &Arc<watch::Sender<Audio>>) {
    let (weak, report) = (Arc::downgrade(connection), Arc::clone(report));
    connection.on_ice_connection_state_change(Box::new(move |state| {
        log::info!("Receiver path: {state:?}");
        let (connection, report) = (weak.upgrade(), Arc::clone(&report));
        Box::pin(async move {
            match (state, connection) {
                (RTCIceConnectionState::Connected, Some(connection)) => {
                    log_selected_candidate(&connection, "android-receiver").await;
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(FIRST_AUDIO_WAIT).await;
                        report.send_if_modified(|audio| {
                            let stuck = *audio == Audio::Connecting;
                            if stuck {
                                *audio = Audio::NoPath;
                            }
                            stuck
                        });
                    });
                }
                (RTCIceConnectionState::Failed, _) => report.send_modify(|audio| {
                    *audio = if *audio == Audio::Live { Audio::Lost } else { Audio::NoPath };
                }),
                _ => {}
            }
        })
    }));
}

fn play_tracks(
    connection: &RTCPeerConnection,
    app: &AppHandle,
    device_id: &str,
    sender: &mpsc::UnboundedSender<SignalClientMessage>,
    report: &Arc<watch::Sender<Audio>>,
) {
    let (app, device_id) = (app.clone(), device_id.to_string());
    let (sender, report) = (sender.clone(), Arc::clone(report));
    connection.on_track(Box::new(move |track, receiver, _| {
        let (app, device_id) = (app.clone(), device_id.clone());
        let (sender, report) = (sender.clone(), Arc::clone(&report));
        Box::pin(async move {
            // The desktop times the round trip from our replies to its reports, and webrtc-rs only
            // handles reports that something reads.
            tauri::async_runtime::spawn(async move { while receiver.read_rtcp().await.is_ok() {} });
            // webrtc-rs reports a track with its first packet, so audio is already arriving.
            match open_playback() {
                Ok((player, decoder)) => {
                    report.send_replace(Audio::Live);
                    play_track(&app, &track, player, decoder, &sender, device_id).await;
                }
                Err(error) => {
                    log::error!("Could not start audio output: {error}");
                    report.send_replace(Audio::NoOutput);
                }
            }
        })
    }));
}

fn open_playback() -> Result<(NativeAudioPlayer, Decoder), String> {
    let decoder = Decoder::new(48_000, Channels::Stereo).map_err(|error| error.to_string())?;
    Ok((NativeAudioPlayer::start()?, decoder))
}

async fn play_track(
    app: &AppHandle,
    track: &TrackRemote,
    mut player: NativeAudioPlayer,
    mut decoder: Decoder,
    sender: &mpsc::UnboundedSender<SignalClientMessage>,
    device_id: String,
) {
    let mut decoded = vec![0.0_f32; DECODED_SAMPLES];
    let mut profiler = AndroidProfiler::new(device_id);
    let mut last_waveform = Instant::now();
    while let Ok((packet, _)) = track.read_rtp().await {
        profiler.record_packet(packet.header.sequence_number, packet.header.timestamp);
        if let Ok(frames) = decoder.decode_float(&packet.payload, &mut decoded, false) {
            let samples = &decoded[..(frames * 2).min(DECODED_SAMPLES)];
            player.push_samples(samples);
            if last_waveform.elapsed() >= WAVEFORM_INTERVAL {
                last_waveform = Instant::now();
                let levels = if is_paused() { vec![0.0; 48] } else { super::waveform::frequency_levels(samples) };
                let _ = app.emit(EVENT_NAME, NativeReceiverEvent::Waveform { levels });
            }
        }
        if let Some(sample) = profiler.next_sample(player.buffer_ms()) {
            let _ = app.emit(EVENT_NAME, NativeReceiverEvent::Quality { sample: sample.clone() });
            let _ = sender.send(SignalClientMessage::ProfilerSample { sample });
        }
    }
}
