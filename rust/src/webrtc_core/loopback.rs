//! Two peers on this computer, joined the way a desktop and a listener are.
use std::sync::Arc;

use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_OPUS};
use webrtc::api::setting_engine::SettingEngine;
use webrtc::api::APIBuilder;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;

pub async fn peer(interceptors: Registry) -> Arc<RTCPeerConnection> {
    crate::crypto::initialize().expect("encryption");
    let mut media = MediaEngine::default();
    media.register_default_codecs().expect("codecs");
    let mut settings = SettingEngine::default();
    settings.set_include_loopback_candidate(true);
    // A test may ask for a packet that did arrive, which would otherwise look like a replay.
    settings.disable_srtp_replay_protection(true);
    let api = APIBuilder::new()
        .with_media_engine(media)
        .with_setting_engine(settings)
        .with_interceptor_registry(interceptors)
        .build();
    Arc::new(api.new_peer_connection(Default::default()).await.expect("peer"))
}

pub fn opus_track() -> Arc<TrackLocalStaticSample> {
    let codec = RTCRtpCodecCapability {
        mime_type: MIME_TYPE_OPUS.to_string(),
        clock_rate: 48_000,
        channels: 2,
        ..Default::default()
    };
    Arc::new(TrackLocalStaticSample::new(codec, "audio".into(), "eko".into()))
}

pub fn silence() -> Sample {
    Sample {
        data: vec![0xf8, 0xff, 0xfe].into(),
        duration: std::time::Duration::from_millis(20),
        ..Default::default()
    }
}

/// `answer_with` turns the phone's own answer into the one the desktop receives.
pub async fn connect(
    desktop: &RTCPeerConnection,
    phone: &RTCPeerConnection,
    answer_with: impl FnOnce(&str) -> String,
) {
    let offer = desktop.create_offer(None).await.expect("offer");
    let mut gathered = desktop.gathering_complete_promise().await;
    desktop.set_local_description(offer).await.expect("local offer");
    let _ = gathered.recv().await;
    phone
        .set_remote_description(desktop.local_description().await.expect("offer with addresses"))
        .await
        .expect("remote offer");
    let answer = phone.create_answer(None).await.expect("answer");
    let mut gathered = phone.gathering_complete_promise().await;
    phone.set_local_description(answer).await.expect("local answer");
    let _ = gathered.recv().await;
    let answer = phone.local_description().await.expect("answer with addresses");
    let answer = RTCSessionDescription::answer(answer_with(&answer.sdp)).expect("readable answer");
    desktop.set_remote_description(answer).await.expect("remote answer");
}
