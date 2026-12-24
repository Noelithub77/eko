use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc;

use super::peer::{Audio, ReceiverPeer};
use super::playback;
use super::reconnect::Reconnect;
use super::signaling_transport::{connect_signaling, leave, ConnectError, SignalEvent, SignalReader, SignalWriter};
use super::EVENT_NAME;
use crate::domain::{
    DeviceConnectionState, JoinRequest, NativeReceiverEvent, QrPairingPayload, SignalClientMessage,
    SignalServerMessage,
};
use crate::eko_media;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// A connection that lasted this long was a good one.
const STABLE_AFTER: Duration = Duration::from_secs(10);
const STREAM_ENDED: &str = "This stream has ended.";
const DIRECT_CONNECTION_ERROR: &str = "Couldn’t make a direct connection. This network may block peer-to-peer connections. Try another Wi-Fi network or a phone hotspot.";

/// Why a connection ended: for good, or to be tried again.
enum End {
    Final(NativeReceiverEvent),
    Retry(String),
}

/// Keeps one phone listening. Signaling and audio end separately, so losing the socket never
/// stops audio that still plays.
pub(super) async fn run(
    app: AppHandle,
    payload: QrPairingPayload,
    request: JoinRequest,
    names: mpsc::UnboundedReceiver<String>,
) {
    playback::connect_controls(&app);
    let (sender, outgoing) = mpsc::unbounded_channel();
    let receiver = Receiver {
        app: app.clone(),
        payload,
        request,
        names,
        sender,
        outgoing,
        peer: None,
        ready_sent: false,
        reconnect: Reconnect::default(),
    };
    let end = receiver.listen().await;
    if let Err(error) = eko_media::stop_session(&app) {
        log::warn!("Media controls did not stop: {error}");
    }
    emit(&app, end);
}

struct Receiver {
    app: AppHandle,
    payload: QrPairingPayload,
    request: JoinRequest,
    names: mpsc::UnboundedReceiver<String>,
    sender: mpsc::UnboundedSender<SignalClientMessage>,
    outgoing: mpsc::UnboundedReceiver<SignalClientMessage>,
    peer: Option<ReceiverPeer>,
    ready_sent: bool,
    reconnect: Reconnect,
}

impl Receiver {
    async fn listen(mut self) -> NativeReceiverEvent {
        loop {
            let started_at = Instant::now();
            let reason = match self.session().await {
                End::Final(event) => return event,
                End::Retry(reason) => reason,
            };
            log::info!("Receiver connection ended: {reason}");
            if started_at.elapsed() >= STABLE_AFTER {
                self.reconnect.settled();
            }
            let Some(delay) = self.reconnect.after_failure(Instant::now(), self.is_live()) else {
                return NativeReceiverEvent::Error { message: reason };
            };
            if !self.is_live() {
                emit(&self.app, NativeReceiverEvent::Connecting { message: "Reconnecting.".to_string() });
            }
            if let Some(End::Final(event)) = self.wait(delay).await {
                return event;
            }
        }
    }

    /// Audio may end while signaling is away, and then waiting longer helps nobody.
    async fn wait(&mut self, delay: Duration) -> Option<End> {
        tokio::select! {
            () = tokio::time::sleep(delay) => None,
            audio = next_audio(&mut self.peer) => self.audio_changed(audio),
        }
    }

    async fn session(&mut self) -> End {
        let connecting = connect_signaling(&self.payload, &self.request.device_id, self.is_live());
        let (mut writer, mut reader) = match tokio::time::timeout(CONNECT_TIMEOUT, connecting).await {
            Ok(Ok(connection)) => connection,
            Ok(Err(ConnectError::StreamEnded)) => return End::Final(closed(STREAM_ENDED)),
            Ok(Err(ConnectError::Unreachable(error))) => {
                log::warn!("Receiver could not open signaling: {error}");
                return End::Retry("Could not reach the desktop.".to_string());
            }
            Err(_) => return End::Retry("The desktop did not answer.".to_string()),
        };
        // Whatever waited here belongs to the connection that ended.
        while self.outgoing.try_recv().is_ok() {}
        self.ask_to_join();
        let end = self.exchange(&mut writer, &mut reader).await;
        leave(writer, reader).await;
        end
    }

    async fn exchange(&mut self, writer: &mut SignalWriter, reader: &mut SignalReader) -> End {
        loop {
            let end = tokio::select! {
                event = reader.next() => match event {
                    SignalEvent::Message(message) => self.receive(message).await,
                    SignalEvent::DesktopReturned => { self.ask_to_join(); None }
                    SignalEvent::StreamEnded => Some(End::Final(closed(STREAM_ENDED))),
                    SignalEvent::Closed(reason) => Some(End::Retry(reason)),
                },
                Some(message) = self.outgoing.recv() => writer.send(&message).await.err().map(End::Retry),
                Some(name) = self.names.recv() => {
                    self.request.device_name.clone_from(&name);
                    self.send(SignalClientMessage::UpdateReceiverName {
                        device_id: self.request.device_id.clone(),
                        name,
                    });
                    None
                }
                audio = next_audio(&mut self.peer) => self.audio_changed(audio),
            };
            if let Some(end) = end {
                return end;
            }
        }
    }

    fn is_live(&self) -> bool {
        self.peer.as_ref().is_some_and(ReceiverPeer::is_live)
    }

    fn send(&self, message: SignalClientMessage) {
        // The receiving half lives in `self`, so this channel cannot be closed.
        let _ = self.sender.send(message);
    }

    fn ask_to_join(&mut self) {
        self.ready_sent = false;
        // Without "resume" the desktop starts new audio, which would interrupt what still plays.
        let resume = self.is_live().then_some(true);
        self.send(SignalClientMessage::JoinRequest { request: JoinRequest { resume, ..self.request.clone() } });
    }

    fn send_ready(&mut self) {
        if !self.ready_sent {
            self.ready_sent = true;
            self.send(SignalClientMessage::ReceiverReady { device_id: self.request.device_id.clone() });
        }
    }

    async fn receive(&mut self, message: SignalServerMessage) -> Option<End> {
        match message {
            SignalServerMessage::ApprovalWaiting { .. } => {
                self.reconnect.waiting_for_approval();
                if !self.is_live() {
                    emit(&self.app, NativeReceiverEvent::Waiting { message: "Waiting for desktop approval.".to_string() });
                }
                None
            }
            SignalServerMessage::JoinRejected { reason } => {
                Some(End::Final(NativeReceiverEvent::Denied { message: reason }))
            }
            SignalServerMessage::PermissionChanged { state, .. } => self.permission_changed(state),
            SignalServerMessage::WebRtcReady { .. } => {
                self.send_ready();
                None
            }
            SignalServerMessage::HostOffer { description } => {
                self.send_ready();
                let answered = ReceiverPeer::answer(
                    &self.app,
                    &self.request.device_id,
                    &self.sender,
                    description.sdp,
                )
                .await;
                match answered {
                    Ok(peer) => {
                        self.peer = Some(peer);
                        None
                    }
                    Err(error) => Some(End::Retry(format!("Could not answer the desktop: {error}"))),
                }
            }
            SignalServerMessage::HostIceCandidate { candidate } => {
                if let Some(peer) = &self.peer {
                    if let Err(error) = peer.add_host_candidate(&candidate).await {
                        log::warn!("Skipped a desktop network address: {error}");
                    }
                }
                None
            }
            SignalServerMessage::ReceiverDelay { latency_ms } => {
                emit(&self.app, NativeReceiverEvent::Delay { latency_ms });
                None
            }
            SignalServerMessage::Error { message } if !self.is_live() => Some(End::Retry(message)),
            _ => None,
        }
    }

    fn permission_changed(&self, state: DeviceConnectionState) -> Option<End> {
        match state {
            DeviceConnectionState::Denied => Some(End::Final(NativeReceiverEvent::Denied {
                message: "Desktop denied this device.".to_string(),
            })),
            DeviceConnectionState::Disconnected => {
                Some(End::Final(closed("Desktop disconnected this device.")))
            }
            DeviceConnectionState::Connecting if !self.is_live() => {
                emit(&self.app, NativeReceiverEvent::Connecting { message: "Connecting native audio.".to_string() });
                None
            }
            // The desktop still counts the audio that was lost here as connected.
            DeviceConnectionState::Connected if self.peer.is_none() => {
                Some(End::Retry("The desktop still plays to the old connection.".to_string()))
            }
            _ => None,
        }
    }

    fn audio_changed(&mut self, audio: Audio) -> Option<End> {
        self.set_media_live(audio == Audio::Live);
        match audio {
            Audio::Connecting => None,
            Audio::Live => {
                self.reconnect.playing();
                emit(&self.app, NativeReceiverEvent::Connected { message: "Native audio connected.".to_string() });
                emit(&self.app, NativeReceiverEvent::Playback { is_playing: !playback::is_paused() });
                None
            }
            Audio::Lost => {
                self.peer = None;
                Some(End::Retry("The audio connection was lost.".to_string()))
            }
            Audio::NoPath => {
                self.peer = None;
                Some(End::Retry(DIRECT_CONNECTION_ERROR.to_string()))
            }
            Audio::NoOutput => Some(End::Final(NativeReceiverEvent::Error {
                message: "Could not start Android audio output.".to_string(),
            })),
        }
    }

    fn set_media_live(&self, live: bool) {
        if let Err(error) = eko_media::set_live(&self.app, live) {
            log::warn!("Media controls did not update: {error}");
        }
    }
}

/// Waits forever without a peer, so it can sit in a `select!`.
async fn next_audio(peer: &mut Option<ReceiverPeer>) -> Audio {
    match peer {
        Some(peer) => peer.next_change().await,
        None => std::future::pending().await,
    }
}

fn closed(message: &str) -> NativeReceiverEvent {
    NativeReceiverEvent::Closed { message: message.to_string() }
}

fn emit(app: &AppHandle, event: NativeReceiverEvent) {
    let _ = app.emit(EVENT_NAME, event);
}
