import { chromium } from "@playwright/test";
import { createHostInbox, createRoom, delay, finishBrowserHost, openSocket, sendToReceiver, startBrowserHost } from "./hosted-test-host.mjs";

const relayUrl = (process.env.EKO_RELAY_URL ?? "https://eko.noelmcv7.workers.dev").replace(
  /\/$/,
  "",
);
const room = await createRoom(relayUrl);
const host = await openSocket(room.socketUrl);
const inbox = createHostInbox(host);
const chromiumPath = process.env.EKO_CHROMIUM_PATH ?? "/usr/bin/chromium";
const browser = await chromium.launch({
  executablePath: chromiumPath,
  headless: true,
  args: ["--autoplay-policy=no-user-gesture-required"],
});

try {
  host.send(JSON.stringify({ type: "hello", role: "host", token: room.hostToken }));
  await inbox.waitForControl("ready");

  const receiverPage = await browser.newPage();
  const pageErrors = [];
  receiverPage.on("pageerror", (error) => pageErrors.push(error.message));
  const pairingHash = new URLSearchParams({
    v: "1",
    h: "192.168.1.20",
    p: "13370",
    r: room.roomId,
    t: room.joinToken,
  });
  await receiverPage.goto(`${room.clientUrl}#${pairingHash}`, { waitUntil: "networkidle" });
  await receiverPage.getByRole("button", { name: "Ask Desktop" }).click();

  const join = await inbox.waitForSignal("joinRequest");
  const deviceId = join.deviceId;
  sendToReceiver(host, deviceId, {
    kind: "approvalWaiting",
    deviceId,
    session: {},
  });
  await receiverPage.getByText("Waiting for the user to accept").waitFor({ state: "visible" });
  sendToReceiver(host, deviceId, {
    kind: "permissionChanged",
    deviceId,
    state: "connecting",
    session: {},
  });
  await inbox.waitForSignal("receiverReady");

  const hostPage = await browser.newPage();
  await hostPage.exposeFunction("sendEkoHostSignal", (payload) => {
    sendToReceiver(host, deviceId, payload);
  });
  await startBrowserHost(hostPage, deviceId);

  await finishBrowserHost(hostPage, inbox);

  await delay(1_000);

  const hostResult = await hostPage.evaluate(async () => {
    const peer = window.__ekoHostPeer;
    const stats = await peer.getStats();
    let bytesSent = 0;
    let selectedCandidateType = "unknown";
    for (const report of stats.values()) {
      if (report.type === "outbound-rtp" && !report.isRemote) {
        bytesSent += report.bytesSent ?? 0;
      }
      if (report.type === "transport" && report.selectedCandidatePairId) {
        const pair = stats.get(report.selectedCandidatePairId);
        const local = pair ? stats.get(pair.localCandidateId) : null;
        selectedCandidateType = local?.candidateType ?? selectedCandidateType;
      }
    }
    return { state: peer.connectionState, bytesSent, selectedCandidateType };
  });
  if (hostResult.state !== "connected" || hostResult.bytesSent <= 0) {
    throw new Error(`WebRTC media did not flow: ${JSON.stringify(hostResult)}`);
  }
  if (hostResult.selectedCandidateType === "relay") {
    throw new Error("Media unexpectedly selected a TURN relay candidate");
  }

  await receiverPage.getByRole("button", { name: "Pause" }).waitFor({ state: "visible" });
  const receiverResult = await receiverPage.evaluate(() => {
    const audio = document.querySelector("audio");
    const stream = audio?.srcObject;
    return {
      hasLiveAudio:
        stream instanceof MediaStream &&
        stream.getAudioTracks().some((track) => track.readyState === "live"),
      paused: audio?.paused ?? true,
      muted: audio?.muted ?? true,
      volume: audio?.volume ?? 0,
    };
  });
  if (
    !receiverResult.hasLiveAudio ||
    receiverResult.paused ||
    receiverResult.muted ||
    receiverResult.volume !== 1 ||
    pageErrors.length > 0
  ) {
    throw new Error(
      `Receiver did not play live audio: ${JSON.stringify({ receiverResult, pageErrors })}`,
    );
  }

  console.log(
    `Eko hosted signaling media test passed: ${hostResult.selectedCandidateType}, ${hostResult.bytesSent} bytes sent`,
  );
} finally {
  host.send(JSON.stringify({ type: "closeRoom" }));
  host.close();
  await browser.close();
}
