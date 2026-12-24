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

    use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_OPUS};
    use webrtc::api::setting_engine::SettingEngine;
    use webrtc::api::APIBuilder;
    use webrtc::media::Sample;
    use webrtc::peer_connection::RTCPeerConnection;
    use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
    use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;

    use super::{report_registry, round_trip_ms};

    async fn loopback_peer() -> RTCPeerConnection {
        let mut media = MediaEngine::default();
        media.register_default_codecs().expect("codecs");
        let mut settings = SettingEngine::default();
        settings.set_include_loopback_candidate(true);
        APIBuilder::new()
            .with_media_engine(media)
            .with_setting_engine(settings)
            .with_interceptor_registry(report_registry())
            .build()
            .new_peer_connection(Default::default())
            .await
            .expect("peer")
    }

    /// The Android app and the desktop use these same two ends.
    #[tokio::test]
    async fn the_sender_learns_the_round_trip_from_a_receiver_that_reads_reports() {
        let (desktop, phone) = (loopback_peer().await, loopback_peer().await);
        let codec = RTCRtpCodecCapability {
            mime_type: MIME_TYPE_OPUS.to_string(),
            clock_rate: 48_000,
            channels: 2,
            ..Default::default()
        };
        let track = Arc::new(TrackLocalStaticSample::new(codec, "audio".into(), "eko".into()));
        let sender = desktop.add_track(Arc::clone(&track) as _).await.expect("track");
        tokio::spawn(async move { while sender.read_rtcp().await.is_ok() {} });
        phone.on_track(Box::new(|track, receiver, _| {
            tokio::spawn(async move { while receiver.read_rtcp().await.is_ok() {} });
            Box::pin(async move { while track.read_rtp().await.is_ok() {} })
        }));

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
        desktop
            .set_remote_description(phone.local_description().await.expect("answer with addresses"))
            .await
            .expect("remote answer");

        let measured = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let sample = Sample {
                    data: vec![0xf8, 0xff, 0xfe].into(),
                    duration: Duration::from_millis(20),
                    ..Default::default()
                };
                let _ = track.write_sample(&sample).await;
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
