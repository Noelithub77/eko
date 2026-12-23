use std::net::TcpListener as StdTcpListener;
use std::sync::atomic::{AtomicU64, Ordering};

use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use super::receiver::{answer_message, receiver_lost, report_failure, updates_for, Told};
use super::{log_dedup, HostContext, SharedSession, PAIRING_PORT};
use crate::domain::{IceCandidateMessage, SignalClientMessage, SignalServerMessage};
use crate::session::room_session::SignalRoute;
use crate::web_client;
use crate::webrtc_core::media_hub::SharedMediaHub;

static NEXT_SOCKET: AtomicU64 = AtomicU64::new(0);

#[derive(Debug)]
pub struct SignalingServer {
    port: u16,
    shutdown: Option<oneshot::Sender<()>>,
    task: tauri::async_runtime::JoinHandle<()>,
}

impl SignalingServer {
    pub fn start(
        session: SharedSession,
        media: SharedMediaHub,
        app: tauri::AppHandle,
    ) -> Result<Self, String> {
        let listener = StdTcpListener::bind(("0.0.0.0", PAIRING_PORT))
            .map_err(|error| format!("Could not start Eko on port {PAIRING_PORT}: {error}"))?;
        listener
            .set_nonblocking(true)
            .map_err(|error| error.to_string())?;
        let listener = TcpListener::from_std(listener)
            .map_err(|error| format!("Could not prepare Eko listener: {error}"))?;
        let port = listener
            .local_addr()
            .map_err(|error| error.to_string())?
            .port();
        let (shutdown, shutdown_receiver) = oneshot::channel();
        let context = HostContext { session, media, app };
        let task = tauri::async_runtime::spawn(run_server(listener, context, shutdown_receiver));

        Ok(Self {
            port,
            shutdown: Some(shutdown),
            task,
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn stop(&mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
        self.task.abort();
    }
}

impl Drop for SignalingServer {
    fn drop(&mut self) {
        self.stop();
    }
}

async fn run_server(
    listener: TcpListener,
    context: HostContext,
    mut shutdown: oneshot::Receiver<()>,
) {
    loop {
        tokio::select! {
            accept_result = listener.accept() => {
                if let Ok((stream, address)) = accept_result {
                    let ip = address.ip().to_string();
                    if log_dedup(&format!("conn:{ip}")) {
                        log::info!("Signaling client connected from {address}");
                    }
                    tauri::async_runtime::spawn(handle_client(stream, context.clone()));
                }
            }
            _ = &mut shutdown => break,
        }
    }
}

async fn handle_client(stream: TcpStream, context: HostContext) {
    let mut peek = [0_u8; 512];
    if let Ok(read) = stream.peek(&mut peek).await {
        if web_client::looks_like_http_client(&peek[..read]) {
            if log_dedup("http:assets") {
                log::info!("Signaling serving HTTP web client assets");
            }
            web_client::serve(stream, context.app).await;
            return;
        }
    }

    let mut socket = match tokio_tungstenite::accept_async(stream).await {
        Ok(socket) => socket,
        Err(error) => {
            log::warn!("Signaling websocket handshake failed: {error}");
            return;
        }
    };
    let route = SignalRoute::Lan(NEXT_SOCKET.fetch_add(1, Ordering::Relaxed));
    let mut device_id = None;
    let left_on_purpose = match serve_receiver(&mut socket, &context, route, &mut device_id).await {
        Ok(left_on_purpose) => left_on_purpose,
        Err(error) => {
            log::warn!("Signaling client dropped: {error}");
            false
        }
    };
    let Some(device_id) = device_id else {
        return;
    };
    // Audio does not need this socket, so only a real goodbye or dead audio ends the device.
    if left_on_purpose || !context.media.has_live_peer(&device_id).await {
        receiver_lost(&context, route, &device_id).await;
    }
}

/// Returns whether the receiver said goodbye. `device_id` is set once it asks to join and then
/// stays the only identity this socket can act for.
async fn serve_receiver(
    socket: &mut WebSocketStream<TcpStream>,
    context: &HostContext,
    route: SignalRoute,
    device_id: &mut Option<String>,
) -> Result<bool, String> {
    let mut changes = context
        .session
        .lock()
        .map_err(|error| error.to_string())?
        .device_changes();
    let (candidates, mut new_candidates) = mpsc::unbounded_channel::<IceCandidateMessage>();
    let mut told = Told::Nothing;
    loop {
        tokio::select! {
            changed = changes.changed() => changed.map_err(|error| error.to_string())?,
            Some(candidate) = new_candidates.recv() => {
                send_json(socket, &SignalServerMessage::HostIceCandidate { candidate }).await?;
                continue;
            }
            message = socket.next() => {
                let text = match message {
                    Some(Ok(Message::Text(text))) => text,
                    Some(Ok(Message::Close(frame))) => {
                        return Ok(frame.is_none_or(|frame| {
                            matches!(frame.code, CloseCode::Normal | CloseCode::Away | CloseCode::Status)
                        }));
                    }
                    Some(Ok(_)) => continue,
                    Some(Err(error)) => return Err(error.to_string()),
                    None => return Err("socket closed without a goodbye".to_string()),
                };
                let message = match serde_json::from_str::<SignalClientMessage>(&text) {
                    Ok(message) => message,
                    Err(error) => {
                        log::warn!("Ignored a receiver message: {error}");
                        continue;
                    }
                };
                if let SignalClientMessage::JoinRequest { request } = &message {
                    device_id.get_or_insert_with(|| request.device_id.clone());
                    told = Told::Nothing;
                }
                let Some(device_id) = device_id.as_deref() else {
                    log::warn!("Ignored a message from a receiver that has not joined");
                    continue;
                };
                match answer_message(context, route, device_id, message).await {
                    Ok(Some(response)) => send_json(socket, &response).await?,
                    Ok(None) => {}
                    Err(error) => log::warn!("Receiver {device_id}: {error}"),
                }
            }
        }
        let Some(device_id) = device_id.as_deref() else {
            continue;
        };
        match updates_for(context, route, device_id, &mut told, &[], &candidates).await {
            Ok(updates) => {
                for update in &updates {
                    send_json(socket, update).await?;
                }
            }
            Err(error) => report_failure(context, device_id, &error),
        }
    }
}

async fn send_json(
    socket: &mut WebSocketStream<TcpStream>,
    message: &SignalServerMessage,
) -> Result<(), String> {
    let json = serde_json::to_string(message).map_err(|error| error.to_string())?;
    socket
        .send(Message::Text(json.into()))
        .await
        .map_err(|error| error.to_string())
}
