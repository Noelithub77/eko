use std::sync::Arc;
use std::time::Duration;

use webrtc::api::interceptor_registry::configure_rtcp_reports;
use webrtc::api::media_engine::MediaEngine;
use webrtc::api::setting_engine::SettingEngine;
use webrtc::api::APIBuilder;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_connection_state::RTCIceConnectionState;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtp_transceiver::rtp_sender::RTCRtpSender;

use super::MediaHub;
use crate::webrtc_core::candidate_path::{connection_path_for, log_selected_candidate};
use crate::webrtc_core::repair::{probe_reply, resend_registry};

/// Browsers hide their LAN address, so the best path to a phone on the same Wi-Fi is one ICE
/// discovers itself. Its default one second wait for something better is only added delay.
const DISCOVERED_PATH_WAIT: Duration = Duration::from_millis(200);

pub(super) async fn new_peer(ice_servers: &[RTCIceServer]) -> Result<Arc<RTCPeerConnection>, String> {
    let mut media_engine = MediaEngine::default();
    media_engine
        .register_default_codecs()
        .map_err(|error| error.to_string())?;
    let mut settings = SettingEngine::default();
    settings.set_prflx_acceptance_min_wait(Some(DISCOVERED_PATH_WAIT));
    let peer = APIBuilder::new()
        .with_media_engine(media_engine)
        .with_setting_engine(settings)
        .with_interceptor_registry(configure_rtcp_reports(resend_registry()))
        .build()
        .new_peer_connection(ice_configuration(ice_servers))
        .await
        .map_err(|error| error.to_string())?;
    Ok(Arc::new(peer))
}

/// webrtc-rs only handles reports and resend requests that something reads. This ends with the peer.
pub(super) fn answer_reports(peer: &Arc<RTCPeerConnection>, sender: Arc<RTCRtpSender>) {
    let weak = Arc::downgrade(peer);
    tauri::async_runtime::spawn(async move {
        let encodings = sender.get_parameters().await.encodings;
        let ssrc = encodings.first().map_or(0, |encoding| encoding.ssrc);
        while let Ok((packets, _)) = sender.read_rtcp().await {
            for reply in packets.iter().filter_map(|packet| probe_reply(packet.as_ref(), ssrc)) {
                let Some(peer) = weak.upgrade() else { return };
                if let Err(error) = peer.write_rtcp(&[Box::new(reply)]).await {
                    log::debug!("Could not answer a round-trip probe: {error}");
                }
            }
        }
    });
}

/// The media path decides whether a device is connected, not its signaling socket.
/// Handlers hold weak references: a strong one would keep every closed peer alive.
pub(super) fn watch_peer(hub: &Arc<MediaHub>, peer: &Arc<RTCPeerConnection>, device_id: &str) {
    let weak_hub = Arc::downgrade(hub);
    let weak_peer = Arc::downgrade(peer);
    let state_device_id = device_id.to_string();
    peer.on_peer_connection_state_change(Box::new(move |state| {
        log::info!("Peer connection state for {state_device_id}: {state:?}");
        let (hub, peer) = (weak_hub.upgrade(), weak_peer.upgrade());
        let device_id = state_device_id.clone();
        Box::pin(async move {
            let (Some(hub), Some(peer)) = (hub, peer) else {
                return;
            };
            match state {
                RTCPeerConnectionState::Connected => hub.peer_connected(&device_id, &peer).await,
                RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed => {
                    hub.peer_lost(&device_id, &peer).await;
                }
                _ => {}
            }
        })
    }));

    let weak_hub = Arc::downgrade(hub);
    let weak_peer = Arc::downgrade(peer);
    let ice_device_id = device_id.to_string();
    peer.on_ice_connection_state_change(Box::new(move |state| {
        log::info!("ICE connection state for {ice_device_id}: {state:?}");
        let (hub, peer) = (weak_hub.upgrade(), weak_peer.upgrade());
        let device_id = ice_device_id.clone();
        Box::pin(async move {
            let (RTCIceConnectionState::Connected, Some(hub), Some(peer)) = (state, hub, peer) else {
                return;
            };
            let path = log_selected_candidate(&peer, &device_id).await;
            if let Some(path) = path.as_ref().and_then(connection_path_for) {
                hub.update_session(|store| store.set_device_connection_path(&device_id, path));
            }
        })
    }));
}

fn ice_configuration(extra_ice_servers: &[RTCIceServer]) -> RTCConfiguration {
    let mut ice_servers = vec![RTCIceServer {
        urls: vec![
            "stun:stun.cloudflare.com:3478".to_string(),
            "stun:stun.cloudflare.com:53".to_string(),
        ],
        ..Default::default()
    }];
    ice_servers.extend_from_slice(extra_ice_servers);
    let config = RTCConfiguration { ice_servers, ..Default::default() };
    #[cfg(test)]
    let config = if std::env::var("EKO_BENCH_FORCE_RELAY").as_deref() == Ok("1") {
        RTCConfiguration { ice_transport_policy: webrtc::peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy::Relay, ..config }
    } else { config };
    config
}

/// Address kinds only: receiver addresses must never reach the log.
pub(super) fn describe_ice_candidate(candidate: &RTCIceCandidateInit) -> String {
    let fields: Vec<&str> = candidate.candidate.split_whitespace().collect();
    let protocol = fields.get(2).copied().unwrap_or("unknown");
    let address = fields.get(4).copied().unwrap_or("unknown");
    let port = fields.get(5).copied().unwrap_or("unknown");
    let candidate_type = fields
        .windows(2)
        .find(|pair| pair[0] == "typ")
        .map(|pair| pair[1])
        .unwrap_or("unknown");
    let address_kind = if address.ends_with(".local") {
        "mdns"
    } else if address.parse::<std::net::Ipv4Addr>().is_ok() {
        "ipv4"
    } else if address.contains(':') {
        "ipv6"
    } else {
        "opaque"
    };
    format!(
        "type={candidate_type} address_kind={address_kind} port={port} protocol={protocol}"
    )
}
