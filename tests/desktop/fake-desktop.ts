import type { Page, WebSocketRoute } from "@playwright/test";

const SIGNALING = "ws://127.0.0.1:44009/eko";
const TONE_HZ = 440;

/** Both ends share one browser, so plain addresses let them connect without a network. */
export const realAudio = {
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ["--disable-features=WebRtcHideLocalIpsWithMdns", "--mute-audio"],
  },
};

type HostWindow = Window & {
  hostPeer?: RTCPeerConnection;
  hostSend?: (message: string) => Promise<void>;
};

type Join = { deviceId: string; resume: boolean };
type Offers = { withhold: boolean };

export type FakeDesktop = {
  joins: Join[];
  /** While withheld, answers never reach the desktop, as if the phone slept mid-connection. */
  offers: Offers;
  /** Drops the socket the way a lost network does, leaving audio alone. */
  dropSignaling: () => Promise<void>;
  /** Ends the audio path while signaling stays up. */
  dropAudio: () => Promise<void>;
  send: (message: object) => void;
};

/** Approves every receiver and sends it a real tone over a real peer connection. */
export async function startFakeDesktop(page: Page): Promise<FakeDesktop> {
  const host = await page.context().newPage();
  await host.goto("about:blank");
  let socket: WebSocketRoute | null = null;
  const joins: Join[] = [];
  const offers: Offers = { withhold: false };
  const send = (message: object): void => socket?.send(JSON.stringify(message));
  await host.exposeFunction("hostSend", (message: string) => socket?.send(message));

  await page.routeWebSocket(SIGNALING, (route) => {
    socket = route;
    route.onMessage((data) => {
      const message: unknown = JSON.parse(String(data));
      if (isJoin(message)) {
        const { deviceId, resume } = message.request;
        joins.push({ deviceId, resume: resume === true });
        send({ kind: "permissionChanged", deviceId, state: resume ? "connected" : "connecting", session: {} });
        if (!resume) void host.evaluate(offerTone, { deviceId, hz: TONE_HZ });
      } else if (offers.withhold) {
        return;
      } else if (isKind(message, "answer") || isKind(message, "iceCandidate")) {
        void host.evaluate(acceptSignal, JSON.stringify(message));
      }
    });
  });

  return {
    joins,
    offers,
    send,
    dropSignaling: async () => { await socket?.close({ code: 1012 }); },
    dropAudio: () => host.evaluate(() => { (window as HostWindow).hostPeer?.close(); }),
  };
}

export async function openReceiver(page: Page): Promise<void> {
  const pairing = { version: 1, local: { host: "127.0.0.1", port: 44009 } };
  const payload = Buffer.from(JSON.stringify(pairing)).toString("base64url");
  await page.goto(`/@fs/${process.cwd()}/tests/desktop/playback-fixture.html#payload=${payload}`);
}

async function offerTone({ deviceId, hz }: { deviceId: string; hz: number }): Promise<void> {
  const host = window as HostWindow;
  host.hostPeer?.close();
  const peer = new RTCPeerConnection();
  host.hostPeer = peer;
  const audio = new AudioContext();
  const oscillator = audio.createOscillator();
  oscillator.frequency.value = hz;
  const output = audio.createMediaStreamDestination();
  oscillator.connect(output);
  oscillator.start();
  peer.addTrack(output.stream.getAudioTracks()[0], output.stream);
  peer.onicecandidate = ({ candidate }) => {
    if (!candidate) return;
    void host.hostSend?.(JSON.stringify({ kind: "hostIceCandidate", candidate: { deviceId, candidate: JSON.stringify(candidate) } }));
  };
  await peer.setLocalDescription();
  await host.hostSend?.(JSON.stringify({ kind: "hostOffer", description: { deviceId, sdp: peer.localDescription?.sdp } }));
}

async function acceptSignal(text: string): Promise<void> {
  const peer = (window as HostWindow).hostPeer;
  const message = JSON.parse(text);
  if (!peer || peer.signalingState === "closed") return;
  if (message.kind === "answer") await peer.setRemoteDescription({ type: "answer", sdp: message.description.sdp });
  else await peer.addIceCandidate(JSON.parse(message.candidate.candidate));
}

function isKind(value: unknown, kind: string): boolean {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === kind;
}

function isJoin(value: unknown): value is { request: { deviceId: string; resume?: boolean } } {
  return isKind(value, "joinRequest");
}
