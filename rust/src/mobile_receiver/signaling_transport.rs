use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::{http::StatusCode, Error as SocketError, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::domain::{QrPairingPayload, SignalClientMessage, SignalServerMessage};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
const LAN_PREFERENCE_WINDOW: Duration = Duration::from_millis(600);
const LEAVE_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum RelayReceiverMessage<'a> {
    Hello {
        role: &'static str,
        token: &'a str,
        device_id: &'a str,
        /// Audio still plays, so the relay must not tell the desktop that this phone left.
        #[serde(skip_serializing_if = "Option::is_none")]
        resume: Option<bool>,
    },
    Signal {
        payload: &'a SignalClientMessage,
    },
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum RelayServerMessage {
    Ready {
        role: String,
    },
    Signal {
        payload: SignalServerMessage,
    },
    HostConnected,
    HostReconnecting,
    RoomClosed,
    Error {
        message: String,
    },
}

pub(super) struct SignalWriter {
    writer: SplitSink<Socket, Message>,
    hosted: bool,
}

pub(super) struct SignalReader {
    reader: SplitStream<Socket>,
    hosted: bool,
}

pub(super) enum SignalEvent {
    Message(SignalServerMessage),
    /// The desktop was away and has forgotten what it was told.
    DesktopReturned,
    StreamEnded,
    Closed(String),
}

#[derive(Debug)]
pub(super) enum ConnectError {
    StreamEnded,
    Unreachable(String),
}

impl std::fmt::Display for ConnectError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::StreamEnded => formatter.write_str("the stream has ended"),
            Self::Unreachable(reason) => formatter.write_str(reason),
        }
    }
}

/// The relay is the only side that knows a stream is over. LAN only knows it got no answer.
fn both_failed(local: &ConnectError, hosted: ConnectError) -> ConnectError {
    match hosted {
        ConnectError::StreamEnded => ConnectError::StreamEnded,
        ConnectError::Unreachable(hosted) => {
            ConnectError::Unreachable(format!("Local signaling failed: {local}. Hosted signaling failed: {hosted}"))
        }
    }
}

/// `resume` says that audio from an earlier connection still plays.
pub(super) async fn connect_signaling(
    payload: &QrPairingPayload,
    device_id: &str,
    resume: bool,
) -> Result<(SignalWriter, SignalReader), ConnectError> {
    let local_url = format!("ws://{}:{}/eko", payload.local.host, payload.local.port);
    let local = open_socket(&local_url);
    tokio::pin!(local);

    let Some(hosted) = payload.hosted.as_ref() else {
        return local.await.map(|socket| split(socket, false));
    };
    let cloud = connect_hosted(&hosted.socket_url, &hosted.join_token, device_id, resume);
    tokio::pin!(cloud);

    let (route, connection) = tokio::select! {
        local_result = &mut local => match local_result {
            Ok(socket) => ("LAN", split(socket, false)),
            Err(local_error) => match cloud.await {
                Ok(connection) => ("hosted, LAN failed", connection),
                Err(cloud_error) => return Err(both_failed(&local_error, cloud_error)),
            },
        },
        cloud_result = &mut cloud => match cloud_result {
            Ok(connection) => match tokio::time::timeout(LAN_PREFERENCE_WINDOW, &mut local).await {
                Ok(Ok(socket)) => ("LAN", split(socket, false)),
                Ok(Err(_)) => ("hosted, LAN failed", connection),
                Err(_) => ("hosted, LAN too slow", connection),
            },
            Err(cloud_error) => match local.await {
                Ok(socket) => ("LAN", split(socket, false)),
                Err(local_error) => return Err(both_failed(&local_error, cloud_error)),
            },
        },
    };
    log::info!("Receiver signaling: {route}");
    Ok(connection)
}

fn split(socket: Socket, hosted: bool) -> (SignalWriter, SignalReader) {
    let (writer, reader) = socket.split();
    (SignalWriter { writer, hosted }, SignalReader { reader, hosted })
}

async fn open_socket(url: &str) -> Result<Socket, ConnectError> {
    match tokio_tungstenite::connect_async(url).await {
        Ok((socket, _)) => Ok(socket),
        Err(SocketError::Http(response)) if response.status() == StatusCode::NOT_FOUND => {
            Err(ConnectError::StreamEnded)
        }
        Err(error) => Err(ConnectError::Unreachable(error.to_string())),
    }
}

async fn connect_hosted(
    url: &str,
    token: &str,
    device_id: &str,
    resume: bool,
) -> Result<(SignalWriter, SignalReader), ConnectError> {
    let (mut writer, mut reader) = split(open_socket(url).await?, true);
    let hello = RelayReceiverMessage::Hello {
        role: "receiver",
        token,
        device_id,
        resume: resume.then_some(true),
    };
    send_json(&mut writer.writer, &hello).await.map_err(ConnectError::Unreachable)?;
    wait_for_ready(&mut reader.reader).await?;
    Ok((writer, reader))
}

async fn wait_for_ready(reader: &mut SplitStream<Socket>) -> Result<(), ConnectError> {
    while let Some(message) = reader.next().await {
        let message = message.map_err(|error| ConnectError::Unreachable(error.to_string()))?;
        let Message::Text(text) = message else {
            continue;
        };
        match serde_json::from_str::<RelayServerMessage>(&text) {
            Ok(RelayServerMessage::Ready { role }) if role == "receiver" => return Ok(()),
            Ok(RelayServerMessage::Error { message }) => return Err(ConnectError::Unreachable(message)),
            Ok(RelayServerMessage::RoomClosed) => return Err(ConnectError::StreamEnded),
            _ => {}
        }
    }
    Err(ConnectError::Unreachable("Hosted signaling closed during authentication.".to_string()))
}

/// The desktop only offers new audio to a phone that left, so leave before asking again.
pub(super) async fn leave(mut writer: SignalWriter, mut reader: SignalReader) {
    let _ = tokio::time::timeout(LEAVE_TIMEOUT, async {
        if writer.writer.close().await.is_ok() {
            while !matches!(reader.next().await, SignalEvent::Closed(_)) {}
        }
    })
    .await;
}

impl SignalWriter {
    pub(super) async fn send(&mut self, message: &SignalClientMessage) -> Result<(), String> {
        if self.hosted {
            send_json(
                &mut self.writer,
                &RelayReceiverMessage::Signal { payload: message },
            )
            .await
        } else {
            send_json(&mut self.writer, message).await
        }
    }
}

impl SignalReader {
    /// Messages this version does not know are skipped, so a newer desktop cannot end the audio.
    pub(super) async fn next(&mut self) -> SignalEvent {
        loop {
            let text = match self.reader.next().await {
                Some(Ok(Message::Text(text))) => text,
                Some(Ok(_)) => continue,
                Some(Err(error)) => return SignalEvent::Closed(error.to_string()),
                None => return SignalEvent::Closed("Signaling connection closed.".to_string()),
            };
            if !self.hosted {
                match serde_json::from_str(&text) {
                    Ok(message) => return SignalEvent::Message(message),
                    Err(error) => log::warn!("Skipped a desktop message: {error}"),
                }
                continue;
            }
            match serde_json::from_str::<RelayServerMessage>(&text) {
                Ok(RelayServerMessage::Signal { payload }) => return SignalEvent::Message(payload),
                Ok(RelayServerMessage::HostConnected) => return SignalEvent::DesktopReturned,
                Ok(RelayServerMessage::RoomClosed) => return SignalEvent::StreamEnded,
                Ok(RelayServerMessage::Error { message }) => log::warn!("Relay reported: {message}"),
                Ok(RelayServerMessage::HostReconnecting | RelayServerMessage::Ready { .. }) => {}
                Err(error) => log::warn!("Skipped a relay message: {error}"),
            }
        }
    }
}

async fn send_json<T: Serialize>(
    writer: &mut SplitSink<Socket, Message>,
    value: &T,
) -> Result<(), String> {
    let json = serde_json::to_string(value).map_err(|error| error.to_string())?;
    writer
        .send(Message::Text(json.into()))
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::{both_failed, ConnectError, RelayReceiverMessage, RelayServerMessage};

    #[test]
    fn hello_matches_the_strict_relay_schema() {
        let hello = |resume| {
            serde_json::to_value(RelayReceiverMessage::Hello {
                role: "receiver",
                token: "test-token",
                device_id: "phone-1",
                resume,
            })
            .expect("Receiver hello should serialize")
        };

        assert_eq!(hello(Some(true))["deviceId"], "phone-1");
        assert_eq!(hello(Some(true))["resume"], true);
        assert!(hello(None).get("resume").is_none());
        assert!(hello(None).get("device_id").is_none());
    }

    #[test]
    fn reads_a_relayed_desktop_message() {
        let message = serde_json::from_str::<RelayServerMessage>(
            r#"{"type":"signal","deviceId":"phone-1","payload":{"kind":"signalAck","message":"ok"}}"#,
        )
        .expect("Worker signal should deserialize");

        assert!(matches!(message, RelayServerMessage::Signal { .. }));
    }

    #[test]
    fn only_the_relay_can_say_that_a_stream_ended() {
        let refused = || ConnectError::Unreachable("refused".to_string());

        assert!(matches!(both_failed(&refused(), ConnectError::StreamEnded), ConnectError::StreamEnded));
        assert!(matches!(both_failed(&ConnectError::StreamEnded, refused()), ConnectError::Unreachable(_)));
    }
}
