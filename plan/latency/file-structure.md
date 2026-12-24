# Files

- `frontend/shared/utils/latency-summary.ts`: shared rolling summaries for UI and operators.
- `frontend/shared/utils/web-rtc-stats.ts`: selected-pair and path interpretation.
- `frontend/web/client/features/playback/`: recent stats and signaling profiler delivery.
- `frontend/desktop/features/devices/`: per-listener delay and detail popup.
- `rust/src/profiler.rs`: bounded validated samples, canonical device and room, frontend command.
- `scripts/latency/`: bounded live profiling, capture comparison and headless media experiments.
- `tests/latency/`: reporting and buffering regressions.
- `.agents/skills/eko-latency/SKILL.md`: discoverable agent workflow.
- `docs/latency.md`: operator reference, measurement limits and ranked approaches.

- `scripts/hosted-receiver.ts`: exact production client asset verification.
- `tests/desktop/web-background.spec.ts`: isolated browser lifecycle and recovery regressions.
- `docs/web-background-playback.md`: primary-source research and device acceptance limits.

Receivers and signaling, December 2026:

- `frontend/shared/utils/web-signaling-client.ts`: browser receiver flow; `web-receiver-peer.ts` owns one audio connection.
- `frontend/web/client/features/playback/background-anchor.ts`: silent anchor for the media session and foreground service.
- `rust/src/signaling/receiver.rs`: the one receiver flow behind hosted and LAN signaling.
- `rust/src/webrtc_core/media_hub/`: desktop peers, their state and the audio loop.
- `rust/src/mobile_receiver/receiver.rs`: Android receiver flow; `peer.rs` plays one offer and `reconnect.rs` decides when to retry or give up.
- `rust/plugins/eko-media/`: Android media service, controls and audio focus.
- `tests/desktop/fake-desktop.ts`: real WebRTC sender for the browser receiver specs.
