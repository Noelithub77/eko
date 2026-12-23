use std::time::{Duration, Instant};

use serde::Deserialize;
use webrtc::ice_transport::ice_server::RTCIceServer;

use crate::domain::HostedPairingDetails;

const DEFAULT_RELAY_URL: &str = "https://eko.noelmcv7.workers.dev";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const CREDENTIALS_TIMEOUT: Duration = Duration::from_secs(4);
/// Well under their lifetime, so a new listener never receives credentials about to expire.
const REUSE_CREDENTIALS: Duration = Duration::from_secs(30 * 60);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoomResponse {
    room_id: String,
    host_token: String,
    join_token: String,
    socket_url: String,
    client_url: String,
}

pub struct HostedRoom {
    room: RoomResponse,
    relay_url: String,
    ice_servers: Vec<RTCIceServer>,
    credentials_at: Option<Instant>,
}

impl HostedRoom {
    pub async fn create() -> Result<Self, String> {
        let relay_url = std::env::var("EKO_RELAY_URL")
            .unwrap_or_else(|_| DEFAULT_RELAY_URL.to_string())
            .trim_end_matches('/')
            .to_string();
        let room = reqwest::Client::new()
            .post(format!("{relay_url}/v1/rooms"))
            .timeout(REQUEST_TIMEOUT)
            .json(&serde_json::json!({}))
            .send()
            .await
            .map_err(|error| format!("Hosted pairing is unavailable: {error}"))?
            .error_for_status()
            .map_err(|error| format!("Hosted pairing was rejected: {error}"))?
            .json::<RoomResponse>()
            .await
            .map_err(|error| format!("Hosted pairing returned invalid data: {error}"))?;
        Ok(Self { room, relay_url, ice_servers: Vec::new(), credentials_at: None })
    }

    pub fn pairing(&self) -> HostedPairingDetails {
        HostedPairingDetails {
            room_id: self.room.room_id.clone(),
            join_token: self.room.join_token.clone(),
            socket_url: self.room.socket_url.clone(),
            client_url: self.room.client_url.clone(),
        }
    }

    pub(super) fn id(&self) -> &str {
        &self.room.room_id
    }

    pub(super) fn host_token(&self) -> &str {
        &self.room.host_token
    }

    pub(super) fn socket_url(&self) -> &str {
        &self.room.socket_url
    }

    pub(super) fn ice_servers(&self) -> &[RTCIceServer] {
        &self.ice_servers
    }

    /// Direct connections work without TURN, so a failure keeps the older credentials.
    pub(super) async fn refresh_credentials(&mut self) {
        if self.credentials_at.is_some_and(|at| at.elapsed() < REUSE_CREDENTIALS) {
            return;
        }
        match self.fetch_credentials().await {
            Ok(ice_servers) => {
                log::info!("Hosted TURN credentials ready ({} ICE servers)", ice_servers.len());
                self.ice_servers = ice_servers;
                self.credentials_at = Some(Instant::now());
            }
            Err(error) => log::warn!("Hosted TURN is unavailable: {error}"),
        }
    }

    async fn fetch_credentials(&self) -> Result<Vec<RTCIceServer>, reqwest::Error> {
        let response = reqwest::Client::new()
            .get(format!("{}/v1/rooms/{}/turn", self.relay_url, self.room.room_id))
            .bearer_auth(&self.room.host_token)
            .timeout(CREDENTIALS_TIMEOUT)
            .send()
            .await?
            .error_for_status()?
            .json::<TurnCredentialsResponse>()
            .await?;
        Ok(response.ice_servers.into_iter().map(Into::into).collect())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnCredentialsResponse {
    ice_servers: Vec<HostedIceServer>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostedIceServer {
    urls: Vec<String>,
    #[serde(default)]
    username: String,
    #[serde(default)]
    credential: String,
}

impl From<HostedIceServer> for RTCIceServer {
    fn from(server: HostedIceServer) -> Self {
        Self {
            urls: server.urls,
            username: server.username,
            credential: server.credential,
        }
    }
}
