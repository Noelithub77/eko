# Google Play listing

Account: Noel Georgi (personal). Package: `com.allpyq.eko`. Testers: email list `L1`, shared with Bunkialo.

## Fields

- App name: eko
- Short description: Hear your computer's sound on your phone and headphones.
- Category: Music & Audio
- Free, no ads, no in-app purchases
- Website: https://eko.allpyq.in/
- Privacy policy: https://github.com/Noelithub77/eko/blob/main/docs/Privacy_Policy.md

## Description

eko plays your computer's sound on your phone. Watch a film on your laptop and listen through the headphones on your phone, or let a few friends listen along.

• Scan the code on your computer, or tap it when it is nearby.
• Press Allow on the computer. Nobody can listen without it.
• Keep listening with the screen off.
• See the delay while you listen.

You need the free eko app on a Windows, Linux or macOS computer, or the eko extension in Chrome. Get them at eko.allpyq.in.

No account and no ads. eko never records your sound, and the connection is encrypted. It goes straight between your devices when the network allows it, and through an encrypted relay when it does not.

## Declarations

- Foreground service, media playback: keeps the sound playing with the screen off, with media controls.
- Camera: reads the pairing code. Images stay on the phone.
- Data safety: collects "Device or other IDs" for app functionality, required, not shared. The random install ID passes through the Worker, which stores it for up to a minute after a phone drops. The join request on the local network is not encrypted, so "encrypted in transit" is answered no.

## Release

Upload the `.aab` from the GitHub release. Only it is built without the self-updater, which Play forbids.
