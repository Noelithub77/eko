use std::collections::HashMap;
use std::time::Duration;

use futures_util::{Sink, SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::{Error as SocketError, Message};

use super::receiver::{answer_message, receiver_lost, report_failure, updates_for, Told};
use super::{push_session_event, HostContext, HostedRoom, SharedSession};
use crate::domain::{IceCandidateMessage, SignalClientMessage, SignalServerMessage};
use crate::session::room_session::SignalRoute;
use crate::webrtc_core::media_hub::SharedMediaHub;

const KEEPALIVE: Duration = Duration::from_secs(30);
/// Two missed replies: the socket died without closing, as after sleep or a network change.
const SILENT_SOCKET: Duration = Duration::from_secs(75);
const MAX_RETRY_SECONDS: u64 = 8;

#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum RelayHostMessage<'a> {
    Hello {
        role: &'static str,
        token: &'a str,
    },
    Signal {
        device_id: &'a str,
        payload: &'a SignalServerMessage,
    },
    CloseRoom,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum RelayServerMessage {
    Ready,
    Signal {
        device_id: String,
        /// Newer receivers may send kinds this version does not know.
        payload: serde_json::Value,
    },
    PeerLeft {
        device_id: String,
    },
    HostConnected,
    HostReconnecting,
    RoomClosed,
    Error {
        message: String,
    },
}

pub struct HostedSignaling {
    shutdown: Option<oneshot::Sender<()>>,
}

impl HostedSignaling {
    pub fn start(
        room: HostedRoom,
        session: SharedSession,
        media: SharedMediaHub,
        app: tauri::AppHandle,
    ) -> Self {
        let context = HostContext { session, media, app };
        let (shutdown, shutdown_receiver) = oneshot::channel();
        tauri::async_runtime::spawn(run_with_reconnect(room, context, shutdown_receiver));
        Self { shutdown: Some(shutdown) }
    }

    pub fn stop(&mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
    }
}

impl Drop for HostedSignaling {
    fn drop(&mut self) {
        self.stop();
    }
}

async fn run_with_reconnect(
    mut room: HostedRoom,
    context: HostContext,
    mut shutdown: oneshot::Receiver<()>,
) {
    let mut retry_seconds = 1;
    loop {
        match run_connection(&mut room, &context, &mut shutdown).await {
            ConnectionEnd::Stopped => break,
            ConnectionEnd::RoomClosed => {
                let message = "Online pairing ended. Restart the stream to pair new devices online.";
                push_session_event(&context.session, &context.app, "warn", message);
                break;
            }
            ConnectionEnd::Retry { message, was_ready } => {
                if was_ready {
                    retry_seconds = 1;
                }
                log::warn!("Hosted signaling disconnected: {message}");
                tokio::select! {
                    _ = &mut shutdown => break,
                    _ = tokio::time::sleep(Duration::from_secs(retry_seconds)) => {}
                }
                retry_seconds = (retry_seconds * 2).min(MAX_RETRY_SECONDS);
            }
        }
    }
    log::info!("Hosted signaling stopped for room {}", room.id());
}

enum ConnectionEnd {
    Stopped,
    RoomClosed,
    Retry { message: String, was_ready: bool },
}

async fn run_connection(
    room: &mut HostedRoom,
    context: &HostContext,
    shutdown: &mut oneshot::Receiver<()>,
) -> ConnectionEnd {
    let mut was_ready = false;
    match relay_loop(room, context, shutdown, &mut was_ready).await {
        Ok(end) => end,
        Err(message) => ConnectionEnd::Retry { message, was_ready },
    }
}

async fn relay_loop(
    room: &mut HostedRoom,
    context: &HostContext,
    shutdown: &mut oneshot::Receiver<()>,
    was_ready: &mut bool,
) -> Result<ConnectionEnd, String> {
    let socket_url = room.socket_url().to_string();
    let (connection, ()) = tokio::join!(
        tokio_tungstenite::connect_async(&socket_url),
        room.refresh_credentials()
    );
    let (socket, _) = match connection {
        Ok(connection) => connection,
        // The relay forgets a room whose desktop stayed away, and will not know it again.
        Err(SocketError::Http(response)) if response.status().as_u16() == 404 => {
            return Ok(ConnectionEnd::RoomClosed);
        }
        Err(error) => return Err(error.to_string()),
    };
    let (mut writer, mut reader) = socket.split();
    send_relay(&mut writer, &RelayHostMessage::Hello { role: "host", token: room.host_token() }).await?;

    let mut changes = context
        .session
        .lock()
        .map_err(|error| error.to_string())?
        .device_changes();
    let (candidates, mut new_candidates) = mpsc::unbounded_channel::<IceCandidateMessage>();
    let mut receivers: HashMap<String, Told> = HashMap::new();
    let mut keepalive = tokio::time::interval(KEEPALIVE);
    let mut heard_at = Instant::now();
    loop {
        tokio::select! {
            _ = &mut *shutdown => {
                let _ = send_relay(&mut writer, &RelayHostMessage::CloseRoom).await;
                return Ok(ConnectionEnd::Stopped);
            }
            changed = changes.changed() => {
                changed.map_err(|error| error.to_string())?;
                for (device_id, told) in &mut receivers {
                    update_receiver(&mut writer, context, room, device_id, told, &candidates).await?;
                }
            }
            Some(candidate) = new_candidates.recv() => {
                let device_id = candidate.device_id.clone();
                send_signal(&mut writer, &device_id, &SignalServerMessage::HostIceCandidate { candidate }).await?;
            }
            _ = keepalive.tick() => {
                if heard_at.elapsed() > SILENT_SOCKET {
                    return Err("Hosted socket went silent".to_string());
                }
                // The relay answers this itself, without waking the room.
                writer.send(Message::Text("ping".into())).await.map_err(|error| error.to_string())?;
            }
            message = reader.next() => {
                let text = match message {
                    Some(Ok(Message::Text(text))) => text,
                    Some(Ok(Message::Close(_))) | None => return Err("Hosted socket closed".to_string()),
                    Some(Ok(_)) => continue,
                    Some(Err(error)) => return Err(error.to_string()),
                };
                heard_at = Instant::now();
                match serde_json::from_str::<RelayServerMessage>(&text) {
                    Ok(RelayServerMessage::Ready) => *was_ready = true,
                    Ok(RelayServerMessage::Signal { device_id, payload }) => {
                        let message = match serde_json::from_value::<SignalClientMessage>(payload) {
                            Ok(message) => message,
                            Err(error) => {
                                log::warn!("Ignored a receiver message: {error}");
                                continue;
                            }
                        };
                        let joins = matches!(message, SignalClientMessage::JoinRequest { .. });
                        match answer_message(context, SignalRoute::Online, &device_id, message).await {
                            Ok(Some(response)) => send_signal(&mut writer, &device_id, &response).await?,
                            Ok(None) if joins => {
                                room.refresh_credentials().await;
                                let told = receivers.entry(device_id.clone()).or_default();
                                *told = Told::Nothing;
                                update_receiver(&mut writer, context, room, &device_id, told, &candidates).await?;
                            }
                            Ok(None) => {}
                            Err(error) => log::warn!("Receiver {device_id}: {error}"),
                        }
                    }
                    Ok(RelayServerMessage::PeerLeft { device_id }) => {
                        receivers.remove(&device_id);
                        receiver_lost(context, SignalRoute::Online, &device_id).await;
                    }
                    Ok(RelayServerMessage::RoomClosed) => return Ok(ConnectionEnd::RoomClosed),
                    Ok(RelayServerMessage::Error { message }) => log::warn!("Hosted relay error: {message}"),
                    Ok(RelayServerMessage::HostConnected | RelayServerMessage::HostReconnecting) => {}
                    Err(_) if text.as_str() == "pong" => {}
                    Err(error) => log::warn!("Ignored a relay message: {error}"),
                }
            }
        }
    }
}

/// One receiver's failure must not end signaling for the others.
async fn update_receiver<S>(
    writer: &mut S,
    context: &HostContext,
    room: &HostedRoom,
    device_id: &str,
    told: &mut Told,
    candidates: &mpsc::UnboundedSender<IceCandidateMessage>,
) -> Result<(), String>
where
    S: Sink<Message> + Unpin,
    S::Error: std::fmt::Display,
{
    match updates_for(context, SignalRoute::Online, device_id, told, room.ice_servers(), candidates).await {
        Ok(updates) => {
            for update in &updates {
                send_signal(writer, device_id, update).await?;
            }
        }
        Err(error) => report_failure(context, device_id, &error),
    }
    Ok(())
}

async fn send_signal<S>(
    writer: &mut S,
    device_id: &str,
    payload: &SignalServerMessage,
) -> Result<(), String>
where
    S: Sink<Message> + Unpin,
    S::Error: std::fmt::Display,
{
    send_relay(writer, &RelayHostMessage::Signal { device_id, payload }).await
}

async fn send_relay<S, T>(writer: &mut S, message: &T) -> Result<(), String>
where
    S: Sink<Message> + Unpin,
    S::Error: std::fmt::Display,
    T: Serialize,
{
    let text = serde_json::to_string(message).map_err(|error| error.to_string())?;
    writer
        .send(Message::Text(text.into()))
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::{RelayHostMessage, RelayServerMessage};
    use crate::domain::SignalServerMessage;

    #[test]
    fn reads_worker_device_id() {
        let message = serde_json::from_str::<RelayServerMessage>(
            r#"{"type":"signal","deviceId":"phone-1","payload":{"kind":"clockSyncRequest","requestId":"clock-1","clientSentAtMs":1}}"#,
        )
        .expect("Worker signal should deserialize");

        match message {
            RelayServerMessage::Signal { device_id, .. } => assert_eq!(device_id, "phone-1"),
            _ => panic!("Expected a Worker signal"),
        }
    }

    #[test]
    fn writes_worker_device_id() {
        let payload = SignalServerMessage::SignalAck {
            message: "ok".to_string(),
        };
        let value = serde_json::to_value(RelayHostMessage::Signal {
            device_id: "phone-1",
            payload: &payload,
        })
        .expect("Host signal should serialize");

        assert_eq!(value["deviceId"], "phone-1");
        assert!(value.get("device_id").is_none());
    }
}
