# Browser background audio

Reviewed against primary browser documentation on 16 October 2026 and tested on an Android 16 emulator on 24 December 2026. Eko's web receiver should continue live audio with the screen locked, another tab selected or another app in front, while the browser permits execution and network access. A powered-off device, terminated browser, discarded tab or unavailable network cannot continue a live stream. Media Session is an integration API, not a guarantee that Android keeps Chrome alive.

## Why audio stopped with the screen off

Chrome gives an audio element that plays only a WebRTC stream no media session and no foreground service. Android then treats the page as an ordinary background app: on the emulator, audio stopped 7 to 9 seconds after the screen turned off and came back only after waking the phone.

**[chosen]** A second, looping audio element (`background-anchor.ts`) plays a silent file for as long as the receiver plays. Chrome shows it as real media, so Android gets a media card and a foreground service, and the page keeps running with the screen off and in Doze. The silent file carries no sound; the WebRTC element still produces everything you hear.

## Playback and recovery

The receiver keeps one HTML audio element attached to its WebRTC stream, next to the silent anchor. Audio delivery does not depend on animation frames or JavaScript packet scheduling. Hiding the page does not pause, detach or close healthy media. The visualizer is a separate analysis graph, not the speaker output.

Opening the pairing link asks the desktop at once, without a button. Browsers hold sound back until the page is tapped, so the first tap anywhere unlocks it, also while the desktop has not answered yet. "Tap to listen" shows only when sound arrives before any tap. The desktop still approves every device. Every `play()` rejection is handled. Playback events update the displayed and Media Session state. A user pause remains separate from a transport interruption, including across reconnection. Pause mutes the audio element while keeping its live stream attached and consuming audio. Play unmutes the current stream without restarting its timeline or requesting approval again. A replacement stream also consumes silently if the user paused. This continues using the network while paused; Disconnect closes the connection. The extension's Listen flow opens this same receiver.

Media Session exposes supported Play, Pause and Stop actions to lock-screen, headset and notification controls. Action handlers stay registered across playback-state updates. Metadata follows desktop media and uses a 512-pixel artwork asset. Optional Audio Session playback mode is feature-detected and a rejected setter cannot break playback. Unsupported actions or missing metadata support are tolerated.

Signaling and audio end separately:

| What is lost | What happens |
| --- | --- |
| Signaling only | Audio keeps playing. The receiver rejoins with `resume`, and the desktop leaves the audio alone. |
| Audio path | The receiver leaves, rejoins and gets new audio without a tap. Chrome needs about 5 to 8 seconds to notice a dead path, and eko waits 2 more. |
| Both, as when changing networks | The same as a lost audio path, after signaling is back. |

Retries wait longer after each failure and start over once a connection is stable. Waking the phone, coming back online, returning to the page or tapping Play retries at once and replaces an attempt that stalled while the phone slept. Desktop rejection, revocation, stream end and the receiver's Disconnect stop automatic retries. Every new connection still uses the desktop approval protocol.

## Browser constraints and choices

- Android ends the media service of any website about 70 seconds after its audio is paused with the screen off. It then removes the media card and cuts the page's network. No website can prevent this. eko reconnects in under a second when the page wakes.
- Chrome's documented Energy Saver freeze criteria exclude audible pages and certain live WebRTC sessions. This policy does not promise survival under memory pressure or Android process termination.
- A frozen page cannot run JavaScript timers. Lifecycle events provide recovery when execution returns. Online signals are hints; connection state determines whether a retry is needed.
- Android audio focus, calls, headphones and other apps may interrupt playback. Do not repeatedly steal focus from another application or override explicit user Pause/Stop.
- Screen Wake Lock keeps a visible screen awake and is released when the document becomes inactive. It does not solve screen-off playback, so eko does not request it.
- A service worker cannot preserve the document's audio element or WebRTC connection after that document is terminated. PWA installation can improve launch/autoplay behavior but does not make playback immortal.
- iOS browsers use platform-specific lifecycle and autoplay rules. Chrome-on-Android proof does not establish iOS behavior. The native Android receiver remains the preferred durable background path.

## Verification

Run `pnpm test:types`, `pnpm lint`, `pnpm ops latency check`, and the focused Playwright cases in `tests/desktop/web-background.spec.ts`, `tests/desktop/live-pause.spec.ts` and `tests/desktop/latency.spec.ts`. The specs play real WebRTC audio from a fake desktop on a second page and cover a lost socket, a lost audio path, calls, waking up, explicit pause and terminal desktop rejection. The live pause spec verifies that playback time advances silently through repeated pause/resume cycles without another join. It does not measure physical output delay.

`pnpm ops receiver --json` compares production `/client/` and its versioned script byte-for-byte against the local `dist/hosted/` build. `pnpm ops deploy` performs the same verification after upload. A healthy `/client/` HTTP response alone cannot detect an old receiver bundle.

The latency media operator tests actual receiver approval, playback, pause/resume and stats through direct or forced TURN in isolated temporary rooms. It does not prove a physical phone's screen-off or battery-manager behavior. Noel confirmed that the updated Chrome/Android web receiver kept playing with the screen off for the requested two-minute check and while another app was in front. This is user-reported physical evidence, not an automated phone trace. The emulator results below replace the open points about calls and network changes for Chrome on Android. A physical phone, iPhone and vendor battery managers remain unverified. Extended acceptance on the target phone: start audio, lock for at least ten minutes, switch apps, exercise headset controls, interrupt Wi-Fi and restore it, and confirm live audio/updated stats on return. Test call interruption separately and respect the other app's audio focus. Do not automate these actions on a user's phone without device authorization.

### Emulator evidence

Android 16, Chrome 133, on battery with the screen off, 24 December 2026:

| Test | Before | After |
| --- | --- | --- |
| Screen off | Silent after 7 to 9 s, until waking | 17.5 minutes, 0 packets lost, no gap |
| Forced Doze | Silent | Keeps playing |
| Media card and foreground service | None | Both |
| Signaling dropped | Audio ended | No audio lost |
| Audio path killed | Stayed silent | Back by itself after about 11 s, before the wait was cut by 3 s |
| Wi-Fi to mobile data | Not measured | Under 4 s of reduced audio |
| Phone call | Not measured | Pauses, then resumes by itself |

## The Android app

Android 17 silences background audio, without any error, unless a foreground media service runs. The app therefore starts one when the user picks a desktop and keeps it through reconnects. Measured on the same emulator, 24 December 2026:

| Test | Result |
| --- | --- |
| Screen off in forced Doze | Keeps playing, 0 packets lost |
| Back button | Keeps playing. It used to close the app and stop the audio. |
| Swiping the app away | Ends listening |
| Signaling dropped | No audio lost |
| Audio path killed | Back by itself after 8.7 s |
| Wi-Fi to mobile data | Back after about 8 s |
| Phone call | Pauses, then resumes by itself |
| Paused while the connection is replaced | Stays paused |
| Android audio service restarted | Output reopens within about 8 s |
| Desktop denies or disconnects | Audio and media controls stop at once |

The emulator runs Android 16, so the Android 17 rule follows from [Android's documentation](https://developer.android.com/about/versions/17/changes/bg-audio) and is not measured here.

## Primary references

- [MediaStream playback](https://www.w3.org/TR/mediacapture-streams/#mediastreams-in-media-elements): live media elements consume current stream data without an application backlog.
- [Chrome autoplay policy](https://developer.chrome.com/blog/autoplay): user interaction, `play()` promises and truthful playback controls.
- [Media Session integration](https://web.dev/articles/media-session): media metadata, lock-screen actions and partial support.
- [Chrome Page Lifecycle](https://developer.chrome.com/docs/web-platform/page-lifecycle-api): hidden/frozen/discarded states and resume events.
- [Chrome Energy Saver freezing](https://developer.chrome.com/blog/freezing-on-energy-saver): eligibility, live WebRTC and background CPU work.
- [Audio Session](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/audioSession): optional experimental playback category.
- [Screen Wake Lock](https://developer.mozilla.org/en-US/docs/Web/API/Screen_Wake_Lock_API): visibility/lifecycle restrictions.
- [Android native background media](https://developer.android.com/media/media3/session/background-playback): foreground media service lifecycle for native applications.

Context7's library lookup did not identify an applicable browser Web APIs catalog; these official browser and platform documents were used directly.
