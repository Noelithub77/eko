//! Sends audio packets again when a receiver reports them missing.
//!
//! A receiver only asks when the replacement can still arrive before it is due, so it needs the
//! round trip. A device that only receives cannot time that alone: it sends a probe and the
//! desktop has to answer.
use webrtc::interceptor::nack::responder::Responder;
use webrtc::interceptor::registry::Registry;
use webrtc::rtcp::extended_report::{
    DLRRReport, DLRRReportBlock, ExtendedReport, ReceiverReferenceTimeReportBlock,
};
use webrtc::rtcp::packet::Packet;

/// 256 packets, about two and a half seconds. Older audio is too late to play anyway.
const KEPT_PACKETS_LOG2: u8 = 8;

/// Keeps recent packets for receivers whose answer says they may ask again.
pub fn resend_registry() -> Registry {
    let mut registry = Registry::new();
    registry.add(Box::new(Responder::builder().with_log2_size(KEPT_PACKETS_LOG2)));
    registry
}

/// The reply that tells a receiver how far away the desktop is. Browsers file the result under the
/// audio stream that `sender_ssrc` names.
pub fn probe_reply(packet: &(dyn Packet + Send + Sync), sender_ssrc: u32) -> Option<ExtendedReport> {
    let probe = packet.as_any().downcast_ref::<ExtendedReport>()?;
    let sent_at = probe.reports.iter().find_map(|block| {
        let time = block.as_any().downcast_ref::<ReceiverReferenceTimeReportBlock>()?;
        Some(time.ntp_timestamp)
    })?;
    // The middle 32 bits, as RFC 3611 asks. The reply leaves at once, so it reports no wait.
    let last_rr = (sent_at >> 16) as u32;
    let reports = vec![DLRRReport { ssrc: probe.sender_ssrc, last_rr, dlrr: 0 }];
    Some(ExtendedReport { sender_ssrc, reports: vec![Box::new(DLRRReportBlock { reports })] })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use tokio::sync::mpsc;
    use webrtc::interceptor::registry::Registry;
    use webrtc::rtcp::extended_report::{
        DLRRReportBlock, ExtendedReport, ReceiverReferenceTimeReportBlock,
    };
    use webrtc::rtcp::transport_feedbacks::transport_layer_nack::{NackPair, TransportLayerNack};

    use super::{probe_reply, resend_registry};
    use crate::webrtc_core::loopback;

    #[tokio::test]
    async fn a_packet_the_receiver_reports_missing_is_sent_again() {
        let desktop = loopback::peer(resend_registry()).await;
        let phone = loopback::peer(Registry::new()).await;
        let track = loopback::opus_track();
        let sender = desktop.add_track(Arc::clone(&track) as _).await.expect("track");
        tokio::spawn(async move { while sender.read_rtcp().await.is_ok() {} });
        let (arrivals, mut arrived) = mpsc::unbounded_channel();
        phone.on_track(Box::new(move |track, _, _| {
            let arrivals = arrivals.clone();
            Box::pin(async move {
                while let Ok((packet, _)) = track.read_rtp().await {
                    let _ = arrivals.send((packet.header.ssrc, packet.header.sequence_number));
                }
            })
        }));
        // The web receiver adds this line to its answer.
        loopback::connect(&desktop, &phone, |answer| {
            answer.replace("opus/48000/2\r\n", "opus/48000/2\r\na=rtcp-fb:111 nack\r\n")
        })
        .await;

        let resent = tokio::time::timeout(Duration::from_secs(10), async {
            let mut wanted = None;
            loop {
                let _ = track.write_sample(&loopback::silence()).await;
                tokio::time::sleep(Duration::from_millis(20)).await;
                while let Ok((media_ssrc, sequence)) = arrived.try_recv() {
                    if wanted == Some(sequence) {
                        return;
                    }
                    if wanted.is_none() {
                        wanted = Some(sequence);
                        let nacks = vec![NackPair { packet_id: sequence, lost_packets: 0 }];
                        let request = TransportLayerNack { sender_ssrc: 1, media_ssrc, nacks };
                        phone.write_rtcp(&[Box::new(request)]).await.expect("request sent");
                    }
                }
            }
        })
        .await;
        assert!(resent.is_ok(), "the packet was never sent again");
    }

    #[test]
    fn a_probe_is_answered_with_the_middle_of_its_own_timestamp() {
        let time = ReceiverReferenceTimeReportBlock { ntp_timestamp: 0x1122_3344_5566_7788 };
        let probe = ExtendedReport { sender_ssrc: 42, reports: vec![Box::new(time)] };
        let reply = probe_reply(&probe, 7).expect("a reply");
        assert_eq!(reply.sender_ssrc, 7);
        let block = reply.reports[0].as_any().downcast_ref::<DLRRReportBlock>().expect("timing");
        assert_eq!((block.reports[0].ssrc, block.reports[0].last_rr), (42, 0x3344_5566));
        assert!(probe_reply(&reply, 7).is_none(), "a reply must not be answered");
    }
}
