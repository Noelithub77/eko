import type { IceCandidateMessage, SignalClientMessage } from "@shared/bindings/tauri";
import { logAudioStats, type WebConnectionPath } from "@shared/utils/web-rtc-stats";
import { formatError } from "@shared/utils/logger";
import { allowResends, letHostStart } from "@shared/utils/lossy-network";
import { preferLiveMusicOpus } from "@shared/utils/opus-answer";
import { STUN_SERVERS, type IceServerSource } from "@shared/utils/web-ice-servers";

/** Browsers wait about five seconds before saying "disconnected"; gaps that heal do so right after. */
const LOST_AFTER_MS = 2_000;
const PATH_CHECK_MS = 2_000;

type ReceiverPeerEvents = {
  send: (message: SignalClientMessage) => void;
  onStream: (stream: MediaStream) => void;
  onLive: () => void;
  onLost: (reason: string) => void;
  onPath: (path: WebConnectionPath) => void;
};

export type ReceiverPeer = {
  connection: RTCPeerConnection;
  /** True once an offer was accepted; a later offer needs a fresh peer. */
  isUsed: () => boolean;
  /** True while audio flows, short gaps included. */
  isLive: () => boolean;
  accept: (sdp: string) => Promise<void>;
  addHostCandidate: (candidate: IceCandidateMessage) => Promise<void>;
  setBufferTarget: (targetMs: number) => void;
  close: () => void;
};

export function createReceiverPeer(
  deviceId: string,
  iceServers: IceServerSource,
  events: ReceiverPeerEvents,
): ReceiverPeer {
  const connection = new RTCPeerConnection({ iceServers: STUN_SERVERS, iceTransportPolicy: "all" });
  const localCandidates: RTCIceCandidateInit[] = [];
  const hostCandidates: IceCandidateMessage[] = [];
  let used = false;
  let live = false;
  let answered = false;
  let closed = false;
  let lostTimer: number | null = null;

  const clearLostTimer = (): void => {
    if (lostTimer !== null) window.clearTimeout(lostTimer);
    lostTimer = null;
  };
  const lose = (reason: string): void => {
    if (closed) return;
    clearLostTimer();
    live = false;
    events.onLost(reason);
  };

  connection.ontrack = ({ streams: [stream] }) => {
    if (!closed && stream) events.onStream(stream);
  };
  connection.onconnectionstatechange = () => {
    if (closed) return;
    const state = connection.connectionState;
    console.log(`[eko] browser connection state: ${state}`);
    clearLostTimer();
    if (state === "connected") {
      live = true;
      events.onLive();
    } else if (state === "disconnected") {
      lostTimer = window.setTimeout(() => lose(state), LOST_AFTER_MS);
    } else if (state === "failed" || state === "closed") {
      lose(state);
    }
  };
  connection.onicecandidate = ({ candidate }) => {
    if (closed || !candidate) return;
    if (answered) sendCandidate(candidate.toJSON());
    else localCandidates.push(candidate.toJSON());
  };
  const pathTimer = window.setInterval(() => logAudioStats(connection, events.onPath), PATH_CHECK_MS);

  function sendCandidate(candidate: RTCIceCandidateInit): void {
    console.log(`[eko] browser local ICE candidate: ${describeIceCandidate(candidate)}`);
    events.send({ kind: "iceCandidate", candidate: { deviceId, candidate: JSON.stringify(candidate) } });
  }

  async function applyIceServers(): Promise<void> {
    try {
      const servers = await iceServers.load();
      if (!closed) connection.setConfiguration({ iceServers: servers, iceTransportPolicy: "all" });
      console.info(`[eko] browser ICE servers ready: ${servers.length} (direct + TURN fallback)`);
    } catch (error: unknown) {
      console.warn(`[eko] hosted TURN unavailable; continuing with direct ICE: ${formatError(error)}`);
    }
  }

  async function applyHostCandidate({ candidate }: IceCandidateMessage): Promise<void> {
    const parsed: unknown = JSON.parse(candidate);
    if (isIceCandidateInit(parsed)) await connection.addIceCandidate(parsed);
  }

  return {
    connection,
    isUsed: () => used,
    isLive: () => live,
    accept: async (sdp) => {
      used = true;
      await applyIceServers();
      if (closed) return;
      await connection.setRemoteDescription({ type: "offer", sdp: letHostStart(allowResends(sdp)) });
      for (const candidate of hostCandidates.splice(0)) await applyHostCandidate(candidate);
      const answer = await connection.createAnswer();
      const plain = answer.sdp ?? "";
      let accepted = preferLiveMusicOpus(plain);
      try {
        await connection.setLocalDescription({ type: "answer", sdp: accepted });
      } catch (error: unknown) {
        console.warn(`[eko] stereo answer refused; using the browser default: ${formatError(error)}`);
        accepted = plain;
        await connection.setLocalDescription({ type: "answer", sdp: accepted });
      }
      if (closed) return;
      events.send({ kind: "answer", description: { deviceId, sdp: allowResends(accepted) } });
      answered = true;
      for (const candidate of localCandidates.splice(0)) sendCandidate(candidate);
    },
    addHostCandidate: async (candidate) => {
      if (closed) return;
      if (connection.remoteDescription) await applyHostCandidate(candidate);
      else hostCandidates.push(candidate);
    },
    setBufferTarget: (targetMs) => {
      for (const receiver of connection.getReceivers()) {
        if (receiver.track.kind !== "audio" || !("jitterBufferTarget" in receiver)) continue;
        try {
          receiver.jitterBufferTarget = targetMs;
        } catch {
          console.warn("[eko] Browser could not apply the requested audio buffer target");
        }
      }
    },
    close: () => {
      closed = true;
      live = false;
      clearLostTimer();
      window.clearInterval(pathTimer);
      connection.close();
    },
  };
}

function isIceCandidateInit(value: unknown): value is RTCIceCandidateInit {
  return (
    typeof value === "object" &&
    value !== null &&
    "candidate" in value &&
    typeof value.candidate === "string"
  );
}

/** Address kinds only: candidate addresses must never reach the console. */
function describeIceCandidate(candidate: RTCIceCandidateInit): string {
  const fields = (candidate.candidate ?? "").trim().split(/\s+/);
  const address = fields[4] ?? "unknown";
  const typeIndex = fields.indexOf("typ");
  const addressKind = address.endsWith(".local")
    ? "mdns"
    : address.includes(":")
      ? "ipv6"
      : address.includes(".")
        ? "ipv4"
        : "opaque";
  return `type=${typeIndex >= 0 ? (fields[typeIndex + 1] ?? "unknown") : "unknown"} addressKind=${addressKind} port=${fields[5] ?? "unknown"} protocol=${fields[2] ?? "unknown"}`;
}
