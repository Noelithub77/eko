import type { SignalClientMessage, SignalServerMessage } from "../../frontend/shared/bindings/tauri";
import { createReceiverPeer } from "../../frontend/shared/utils/web-receiver-peer";
import { HostPeers } from "../../extension/runtime/peers";
import { HostSession } from "../../extension/runtime/session";

const DEVICE = "phone";

/** Joins the web receiver to the extension's sender and reads what the browser reports. */
async function verify(): Promise<void> {
  const audio = new AudioContext();
  const oscillator = audio.createOscillator();
  const output = audio.createMediaStreamDestination();
  oscillator.connect(output);
  oscillator.start();

  const session = new HostSession("room", "token");
  let toReceiver = Promise.resolve();
  const host = new HostPeers(session, output.stream, () => [], (_device, message) => {
    toReceiver = toReceiver.then(() => receive(message));
  }, () => {});
  const receiver = createReceiverPeer(DEVICE, { load: async () => [], refresh: async () => [] }, {
    send: (message: SignalClientMessage) => {
      if (message.kind === "answer") void host.answer(DEVICE, message.description.sdp);
      else if (message.kind === "iceCandidate") void host.candidate(DEVICE, message.candidate.candidate);
    },
    onStream: () => {}, onLive: () => {}, onLost: () => {}, onPath: () => {},
  });
  async function receive(message: SignalServerMessage): Promise<void> {
    if (message.kind === "hostOffer") await receiver.accept(message.description.sdp);
    else if (message.kind === "hostIceCandidate") await receiver.addHostCandidate(message.candidate);
  }

  try {
    session.request({ deviceId: DEVICE, deviceName: "Phone", method: "qr" });
    session.allow(DEVICE);
    await host.ready(DEVICE);
    const deadline = Date.now() + 15_000;
    let state = "no audio";
    while (Date.now() < deadline) {
      const stats = [...(await receiver.connection.getStats()).values()];
      const inbound = stats.find((entry) => entry.type === "inbound-rtp");
      const remote = stats.find((entry) => entry.type === "remote-outbound-rtp");
      const role = stats.find((entry) => entry.type === "transport")?.dtlsRole;
      // Chrome only counts requests while it may send them, and only times the trip once answered.
      const mayAsk = typeof inbound?.nackCount === "number";
      const timed = Number(remote?.roundTripTimeMeasurements ?? 0) > 0;
      if (mayAsk && timed && role === "server") return;
      if (inbound?.packetsReceived > 0) state = `asks for lost packets: ${mayAsk}, times the round trip: ${timed}, handshake role: ${role}`;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(state);
  } finally {
    receiver.close();
    host.closeAll();
    await audio.close();
  }
}

void verify()
  .then(() => { document.body.dataset.lossyNetworkTest = "passed"; })
  .catch((error: unknown) => { document.body.dataset.lossyNetworkTest = error instanceof Error ? error.message : "failed"; });
