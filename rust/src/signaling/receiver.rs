use tokio::sync::mpsc;
use webrtc::ice_transport::ice_server::RTCIceServer;

use super::{emit_room_session, push_session_event, unix_time_ms, HostContext};
use crate::domain::{
    DeviceConnectionState, IceCandidateMessage, SignalClientMessage, SignalServerMessage,
};
use crate::session::room_session::SignalRoute;

const PLAYBACK_JITTER_BUFFER_TARGET_MS: u16 = 40;
const PLAYBACK_SCHEDULE_LEAD_MS: f64 = 40.0;

/// The last thing a receiver was told about itself, so it hears each change once.
#[derive(Debug, Default, PartialEq)]
pub(super) enum Told {
    #[default]
    Nothing,
    State(DeviceConnectionState),
    Forgotten,
}

/// Handles one message. `device_id` is the identity this connection joined with, which always
/// overrides the one written in the message.
pub(super) async fn answer_message(
    context: &HostContext,
    route: SignalRoute,
    device_id: &str,
    message: SignalClientMessage,
) -> Result<Option<SignalServerMessage>, String> {
    match message {
        SignalClientMessage::JoinRequest { mut request } => {
            request.device_id = device_id.to_string();
            let mut store = context.session.lock().map_err(|error| error.to_string())?;
            store.join_through(device_id, route);
            Ok(match store.submit_join_request(request) {
                Ok(session) => {
                    emit_room_session(&context.app, session);
                    None
                }
                Err(reason) => Some(SignalServerMessage::JoinRejected { reason }),
            })
        }
        SignalClientMessage::Answer { mut description } => {
            description.device_id = device_id.to_string();
            context.media.accept_answer(description).await?;
            Ok(Some(SignalServerMessage::PlaybackSchedule {
                play_at_server_ms: unix_time_ms() + PLAYBACK_SCHEDULE_LEAD_MS,
                jitter_buffer_target_ms: PLAYBACK_JITTER_BUFFER_TARGET_MS,
            }))
        }
        SignalClientMessage::IceCandidate { mut candidate } => {
            candidate.device_id = device_id.to_string();
            context.media.add_ice_candidate(candidate).await?;
            Ok(None)
        }
        SignalClientMessage::ClockSyncRequest {
            request_id,
            client_sent_at_ms,
        } => {
            let now = unix_time_ms();
            Ok(Some(SignalServerMessage::ClockSyncResponse {
                request_id,
                client_sent_at_ms,
                server_received_at_ms: now,
                server_sent_at_ms: now,
            }))
        }
        SignalClientMessage::UpdateReceiverName { name, .. } => {
            let mut store = context.session.lock().map_err(|error| error.to_string())?;
            emit_room_session(
                &context.app,
                store.update_device_name(device_id.to_string(), name),
            );
            Ok(None)
        }
        SignalClientMessage::ProfilerSample { sample, wants_delay } => {
            let sample = crate::profiler::with_native_transport(sample, &context.media).await;
            let delay = sample.latency_ms.filter(|_| wants_delay == Some(true));
            crate::profiler::record_receiver(sample, device_id, &context.session)?;
            Ok(delay.map(|latency_ms| SignalServerMessage::ReceiverDelay { latency_ms }))
        }
        // The desktop offers as soon as a device is allowed, so "ready" carries no news.
        SignalClientMessage::ReceiverReady { .. } => Ok(None),
        SignalClientMessage::Offer { .. } => Err("Receivers answer the desktop's offer.".into()),
    }
}

/// Everything this receiver must hear since it was last told. An allowed device gets its audio
/// offer here, and a denied or forgotten one loses its audio.
pub(super) async fn updates_for(
    context: &HostContext,
    route: SignalRoute,
    device_id: &str,
    told: &mut Told,
    ice_servers: &[RTCIceServer],
    candidates: &mpsc::UnboundedSender<IceCandidateMessage>,
) -> Result<Vec<SignalServerMessage>, String> {
    let (state, session) = {
        let store = context.session.lock().map_err(|error| error.to_string())?;
        if !store.speaks_for(device_id, route) {
            return Ok(Vec::new());
        }
        (store.device_state(device_id), store.snapshot())
    };
    let current = state.clone().map_or(Told::Forgotten, Told::State);
    if *told == current {
        return Ok(Vec::new());
    }
    *told = current;

    let permission = |state| SignalServerMessage::PermissionChanged {
        device_id: device_id.to_string(),
        state,
        session: session.clone(),
    };
    Ok(match state {
        Some(DeviceConnectionState::Pending) => vec![SignalServerMessage::ApprovalWaiting {
            device_id: device_id.to_string(),
            session,
        }],
        Some(DeviceConnectionState::Connecting) => {
            let offer = context
                .media
                .create_sender_offer(device_id, ice_servers, candidates.clone())
                .await;
            match offer {
                Ok(description) => vec![
                    permission(DeviceConnectionState::Connecting),
                    SignalServerMessage::HostOffer { description },
                ],
                Err(error) => {
                    receiver_lost(context, route, device_id).await;
                    return Err(format!("Could not offer audio: {error}"));
                }
            }
        }
        Some(DeviceConnectionState::Connected) => {
            vec![permission(DeviceConnectionState::Connected)]
        }
        Some(DeviceConnectionState::Denied) => {
            context.media.close_peer(device_id).await;
            vec![permission(DeviceConnectionState::Denied)]
        }
        // Receivers read "disconnected" as the user's choice and stop. Lost audio only needs a rejoin.
        Some(DeviceConnectionState::Disconnected | DeviceConnectionState::Failed) => Vec::new(),
        None => {
            context.media.close_peer(device_id).await;
            vec![permission(DeviceConnectionState::Disconnected)]
        }
    })
}

pub(super) async fn receiver_lost(context: &HostContext, route: SignalRoute, device_id: &str) {
    let speaks = context
        .session
        .lock()
        .is_ok_and(|store| store.speaks_for(device_id, route));
    if !speaks {
        return;
    }
    context.media.close_peer(device_id).await;
    match context.session.lock() {
        Ok(mut store) => {
            emit_room_session(&context.app, store.mark_device_disconnected(device_id));
        }
        Err(error) => log::warn!("Could not mark a receiver disconnected: {error}"),
    }
}

pub(super) fn report_failure(context: &HostContext, device_id: &str, error: &str) {
    log::warn!("Receiver {device_id}: {error}");
    push_session_event(&context.session, &context.app, "warn", error);
}
