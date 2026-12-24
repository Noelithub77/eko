# Android app

The app stays next to the web receiver, with a calmer design, its own updates and a Google Play release.

## Screens

**[chosen]** Ink background, a dim coral and teal glow that never mixes, and one idea per screen. See [the screens](design/screens.avif).

- **Connect:** the camera is on in a circle. Computers on this Wi-Fi appear as cards below it, and nothing about nearby shows when there are none.
- **Waiting:** "Press Allow on nomarchy".
- **Listening:** a coral line for the sound and a teal line that follows as its echo. The only number is the delay.
- **Denied or lost:** ask again, or go back.

Rejected: a full-screen camera, a list with arrows, round spiky bars and more than one statistic.

The phone's name is its model. Renaming has no place in the approved screens.

## Computer names and delay

- Desktops announce their computer name and their own mDNS names, because two desktops used to clash as `eko.local`.
- The app holds a Wi-Fi multicast lock while it is on screen. Many phones drop announcements without it.
- Only the desktop can time the network for the app, so it answers a profiler sample with `ReceiverDelay`. It does so only when the phone sets `wantsDelay`, because Android 0.5 ends its audio on an unknown message.

## Package

**[chosen]** `com.allpyq.eko` is the application id. The Kotlin namespace and the Tauri identifier stay `com.codialo.eko`, so desktop settings and updates keep working. Phones with an older APK get a second app and must remove the old one.

## Google Play

**[chosen]** Publish from the personal account "Noel Georgi" with the tester list used for Bunkialo. Google asks that account for 12 testers over 14 days before production. The organization account "Colenva" is exempt but would show Colenva as the publisher.

Android builds run on GitHub Actions, never on the laptop.
