/** A stand-in desktop for tests: a hosted room, its signaling and a browser that sends a tone. */

export async function createRoom(baseUrl) {
  const health = await fetch(`${baseUrl}/health`);
  if (!health.ok) {
    throw new Error(`Relay health failed with ${health.status}`);
  }
  const response = await fetch(`${baseUrl}/v1/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  if (!response.ok) {
    throw new Error(`Room creation failed with ${response.status}`);
  }
  return response.json();
}

export async function startBrowserHost(page, deviceId) {
  await page.evaluate(
    async ({ receiverId }) => {
      const peer = new RTCPeerConnection({
        iceServers: [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] }],
        iceTransportPolicy: "all",
      });
      window.__ekoHostPeer = peer;
      const audio = new AudioContext();
      const oscillator = audio.createOscillator();
      const destination = audio.createMediaStreamDestination();
      oscillator.connect(destination);
      oscillator.start();
      await audio.resume();
      peer.addTrack(destination.stream.getAudioTracks()[0], destination.stream);
      peer.onicecandidate = (event) => {
        if (event.candidate) {
          void window.sendEkoHostSignal({
            kind: "hostIceCandidate",
            candidate: {
              deviceId: receiverId,
              candidate: JSON.stringify(event.candidate.toJSON()),
            },
          });
        }
      };
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      await window.sendEkoHostSignal({
        kind: "hostOffer",
        description: { deviceId: receiverId, sdp: peer.localDescription.sdp },
      });
    },
    { receiverId: deviceId },
  );
}

export function createHostInbox(socket) {
  const controls = [];
  const signals = [];
  const signalKinds = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.type !== "signal") {
      controls.push(message);
      return;
    }
    if (message.payload?.kind === "clockSyncRequest") {
      const now = Date.now();
      sendToReceiver(socket, message.deviceId, {
        kind: "clockSyncResponse",
        requestId: message.payload.requestId,
        clientSentAtMs: message.payload.clientSentAtMs,
        serverReceivedAtMs: now,
        serverSentAtMs: Date.now(),
      });
      return;
    }
    signals.push(message);
    signalKinds.push(message.payload?.kind ?? "unknown");
  });
  return {
    signalKinds,
    waitForControl: (type) => waitForItem(controls, (message) => message.type === type),
    waitForSignal: (kind) =>
      waitForItem(signals, (message) => message.payload?.kind === kind, false),
    takeSignals: (kind) => takeItems(signals, (message) => message.payload?.kind === kind),
  };
}

function waitForItem(items, matches, remove = true) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 10_000;
    const check = () => {
      const index = items.findIndex(matches);
      if (index !== -1) {
        const [item] = remove ? items.splice(index, 1) : [items[index]];
        resolve(item);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error("Timed out waiting for relay workflow message"));
        return;
      }
      setTimeout(check, 20);
    };
    check();
  });
}

function takeItems(items, matches) {
  const selected = [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (matches(items[index])) {
      selected.unshift(...items.splice(index, 1));
    }
  }
  return selected;
}

export function sendToReceiver(socket, deviceId, payload) {
  socket.send(JSON.stringify({ type: "signal", deviceId, payload }));
}

export function openSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.addEventListener("open", () => resolve(socket), { once: true });
    socket.addEventListener("error", () => reject(new Error(`Could not open ${url}`)), {
      once: true,
    });
  });
}

export function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** Takes the receiver's answer and candidates until the sound connects. */
export async function finishBrowserHost(page, inbox) {
  const answer = await inbox.waitForSignal("answer");
  const answerIndex = inbox.signalKinds.indexOf("answer");
  const firstCandidateIndex = inbox.signalKinds.indexOf("iceCandidate");
  if (firstCandidateIndex !== -1 && firstCandidateIndex < answerIndex) {
    throw new Error("Receiver sent an ICE candidate before its SDP answer");
  }
  await page.evaluate(async (description) => {
    await window.__ekoHostPeer.setRemoteDescription({ type: "answer", sdp: description.sdp });
  }, answer.payload.description);

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    for (const message of inbox.takeSignals("iceCandidate")) {
      const candidate = JSON.parse(message.payload.candidate.candidate);
      await page.evaluate(async (value) => {
        await window.__ekoHostPeer.addIceCandidate(value);
      }, candidate);
    }
    const state = await page.evaluate(() => window.__ekoHostPeer.connectionState);
    if (state === "connected") {
      break;
    }
    await delay(100);
  }
}
