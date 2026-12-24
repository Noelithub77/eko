use webrtc::api::interceptor_registry::configure_rtcp_reports;
use webrtc::interceptor::registry::Registry;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::stats::StatsReportType;

/// Both ends exchange RTP reports once a second. They are the only measure of the round trip,
/// because webrtc-ice 0.17 leaves its own timing at zero.
pub fn report_registry() -> Registry {
    configure_rtcp_reports(Registry::new())
}

/// Known on the sending side, once the receiver has answered a report.
pub async fn round_trip_ms(peer: &RTCPeerConnection) -> Option<f64> {
    peer.get_stats().await.reports.values().find_map(|report| match report {
        StatsReportType::RemoteInboundRTP(stream) => {
            stream.round_trip_time.filter(|time| time.is_finite() && *time >= 0.0)
        }
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use super::{report_registry, round_trip_ms};
    use crate::webrtc_core::loopback;

    /// The Android app and the desktop use these same two ends.
    #[tokio::test]
    async fn the_sender_learns_the_round_trip_from_a_receiver_that_reads_reports() {
        let desktop = loopback::peer(report_registry()).await;
        let phone = loopback::peer(report_registry()).await;
        let track = loopback::opus_track();
        let sender = desktop.add_track(Arc::clone(&track) as _).await.expect("track");
        tokio::spawn(async move { while sender.read_rtcp().await.is_ok() {} });
        phone.on_track(Box::new(|track, receiver, _| {
            tokio::spawn(async move { while receiver.read_rtcp().await.is_ok() {} });
            Box::pin(async move { while track.read_rtp().await.is_ok() {} })
        }));
        loopback::connect(&desktop, &phone, str::to_string).await;

        let measured = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let _ = track.write_sample(&loopback::silence()).await;
                if let Some(round_trip) = round_trip_ms(&desktop).await {
                    return round_trip;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("a round trip within ten seconds");
        assert!(measured < 1_000.0, "loopback took {measured} ms");
    }
}
