# Reduce audio delay

User chose balanced tuning: low delay with protection against crackles.

**[chosen]** Repair profiling, compare real paths, bound stale queues and use a modest browser target. Retain native Android, existing approval and TURN fallback. The user approved a direct declaration of the already-locked Rustls library to select its existing `ring` provider.

Alternatives: zero buffers minimize deliberate waiting but increase dropouts; large fixed buffers smooth unstable networks but hurt lip sync. Browser receiver rewrites and protocol changes add risk without first isolating the delay.

Baseline: the running desktop had no connected peer or profiler samples. The old latency test used literal zeroes. Browser stats used lifetime buffer averages and an arbitrary succeeded ICE pair, and sent hosted profiles to the website rather than the desktop. Linux capture supplied no fragment size. Android allowed 96,000 interleaved samples (1000 ms at 48 kHz stereo).

Implement recent interval stats, selected-pair RTT, a labeled partial estimate, bounded per-device windows, a delay popup and network advice. Compare capture fragments and browser targets with real operators. End-to-end speaker and movie lip-sync acceptance requires the actual receiver and physical output; never infer it from RTT.

## Verified results

- Three capture probes: server default averaged 1799.4, 1802.2 and 1802.5 ms; 20 ms fragments averaged 0.45, 0.82 and 1.29 ms. These are record queue readings after packet reads, not physical end-to-end delay.
- Sustained running Linux pipeline: 8712 frames, capture queue average 1.84 ms, sender queue 0.17 ms, encode 0.57 ms, no stale drops or write errors; no connected receiver during that snapshot.
- Frozen browser matrix: all 12 direct/relay udp/tcp/tls target combinations passed; four selected-40-ms repeats passed; all 128 coded probes detected. A repeated tls route still buffered roughly one second despite its target, so targets are not hard caps.
- The 40 ms setting avoids the large default start wait and balances the direct/tcp/tls measurements. Retain UDP and direct-media preference plus secure tcp/tls fallback.
- `pnpm ops latency media --max-delay-ms 1` correctly failed the measured budget while retaining `workflowSuccess: true`.
- Six statistics/profiler regressions, two latency UI tests and existing desktop layout/core checks passed. Rust unit tests passed; native hardware playback is not proved.
- Full aggregate data and stage timelines: `docs/reports/latency-2026-10-16.html`.

## Native encryption initialization

The user approved the direct Rustls 0.23.40 declaration. Startup and standalone media initialization now select `ring` before networking, with idempotent handling of concurrent initialization. The locked package version is unchanged. `cargo check --offline` and 21 library tests passed, including a regression constructing both TLS builders with both provider features enabled.

The production Rust-to-browser direct and forced UDP TURN workflows passed without a crypto panic. Both endpoints selected relay candidates for UDP TURN; audio packets, approval, pause/resume and profile delivery were verified. Forced TCP and TLS native trials reached answer exchange but failed to connect. The pinned upstream `webrtc-ice` 0.17.1 relay gatherer implements UDP only and explicitly leaves TCP/TLS unimplemented. This transport limitation needs a separate implementation or library decision; browser-to-browser TCP/TLS success does not prove native support.

The global headless Windows VM skill and operators are implemented and committed in dotfiles. The user approved prerequisites and virtual audio. The default VM now has the native toolchain, a healthy virtual speaker and a passing WASAPI/Opus pipeline. Three optimized probes encoded 136/149/149 frames without write errors. Recovery after 500/1000 ms consumer stalls took 13.5/18.5 ms. QPC timestamp coverage was sparse, so capture age remains unproven; see `docs/windows-vm-testing.md` for precise evidence and limits. All configured platform artifact builds passed, with an Android-only retry after an SDK setup fix; see `docs/platform-builds.md`.

## Receiver telemetry and background recovery

**[chosen]** Fix the hosted receiver version mismatch and verify exact script bytes after deployment. The live desktop had connected media but no receiver profiler samples; production `/client/` still served a bundle without signaling-based profiler delivery. Bound the desktop measuring state to ten seconds and explain missing/unsupported stats without inventing a delay.

**[chosen]** Keep the HTML audio/WebRTC path active while hidden, retain Media Session controls across state changes, tolerate optional browser APIs and retry transient failures in the background with one in-flight attempt and a fifteen-second cooldown. Preserve explicit pause and stop retries on desktop rejection/revocation or stream end. Research and acceptance boundaries are in `docs/web-background-playback.md`.

Headless regression tests cover lifecycle events, API failures, reconnect failure/retry, terminal rejection and media actions. Frozen receiver experiments cover direct and forced UDP/TCP/TLS TURN, approval, audio, pause/resume and signaling profiler samples. Noel confirmed that delay values appeared after refreshing the listeners and that the updated web receiver kept playing during the two-minute screen-off/background check. Longer lock-screen runs, call audio focus and network switching remain unverified.

## Consistent receivers and a shorter path, 24 December 2026

The request was a full audit, a smaller delay and receivers that keep playing with the screen off. The web receiver came first.

- **[chosen]** Give the web receiver a silent looping anchor, so Android grants it a media session and a foreground service. A lone WebRTC stream gets neither. Alternative: send everyone to the native app, which leaves the hosted link broken.
- **[chosen]** Treat signaling and audio as separate connections. A receiver that still plays rejoins with `resume`, and the desktop, relay and extension leave its audio alone. Alternative: longer timeouts, which only delay the same gap.
- **[chosen]** Send 10 ms Opus packets and keep the 40 ms browser buffer. A 20 ms buffer would save about 10 ms more on clean networks but gives up protection against stalls, which the balanced tuning rules out.
- **[chosen]** Declare audio lost after 2 seconds of "disconnected" in the browser, and after 8 seconds without packets in the Android app. A deliberate disconnect always arrives before that.
- **[chosen]** Let Rust, not the web view, start and stop the Android media service. It starts when the user picks a desktop, because Android requires a visible app, and runs through reconnects. Android 17 silences background audio without such a service.
- **[chosen]** Swiping the Android app away ends listening, because Tauri ends the process with its screen. The Back button now sends the app to the background instead of closing it, so the audio goes on.
- **[chosen]** The Android app gives way to calls and other players and pauses when headphones are unplugged, as the web receiver does through Chrome.

Audit findings, including the approval bypass that this work fixed, and all measurements are in `docs/reports/receiver-audit-2026-12-24.html`.

Considered and left out: stats over a data channel, packet priority marking, an adaptive buffer of our own, a low-latency Wi-Fi lock and Opus loss concealment in the Android app. The last two need a real phone to measure.

Release order: deploy the relay and hosted receiver first, then the desktop and Android apps. An old relay refuses `resume`; a new Android app then keeps its audio but cannot rejoin until that audio ends.

## Steadier audio on bad networks, 24 December 2026

Noel asked for a further boost and a more stable delay, with the web receiver and the Chrome extension first.

- **[chosen]** Resend lost packets when the browser asks. The receiver switches it on, so extension hosts gain from a web deploy alone and desktops from their next version. Alternative: send every packet twice (RED), which works for Firefox and long distances too, but nearly doubles the data and so the relay cost.
- **[chosen]** Swap the handshake roles from the receiver. It also fixes desktops that are already installed. Alternative: patch the `dtls` crate, which only helps after an update.
- **[chosen]** Give the Android app four seconds from a working path to its first sound, then reconnect. It has webrtc-rs on both ends, so swapping roles cannot help there.
- **[chosen]** Keep the 40 ms buffer.

Measurements and limits are in `docs/latency.md`. Still open: redundancy for long round trips, only while loss is reported, because it raises relay cost.
