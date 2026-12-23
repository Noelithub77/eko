import type {
  JoinRequest,
  SignalClientMessage,
  SignalServerMessage,
  StreamProfilerSample,
} from "@shared/bindings/tauri";
import type { PairingLinkPayload } from "@shared/types/pairing-link";
import type { WebConnectionPath } from "@shared/utils/web-rtc-stats";
import { formatError } from "@shared/utils/logger";
import { createIceServerSource, RoomEndedError } from "@shared/utils/web-ice-servers";
import {
  calibrateClock,
  clearPlaybackSync,
  createPlaybackSyncState,
  fallbackPlaybackTime,
  resolveClockSample,
  scheduleStreamDelivery,
} from "@shared/utils/web-playback-sync";
import { createReceiverPeer, type ReceiverPeer } from "@shared/utils/web-receiver-peer";
import {
  createSignalTransport,
  parseRelayMessage,
  type SignalTransport,
} from "@shared/utils/web-signaling-transport";

const DEFAULT_JITTER_BUFFER_TARGET_MS = 40;
const RETRY_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** A connection that lasted this long was healthy, so the next drop retries at once. */
const STABLE_AFTER_MS = 10_000;
const LEAVE_TIMEOUT_MS = 1_000;
const PROBE_TIMEOUT_MS = 3_000;
/** An attempt still unfinished after this long was cut off by the phone sleeping. */
const STALLED_AFTER_MS = 3_000;
/** Installed desktops lose the offer if "ready" arrives before it; extension hosts need "ready" first. */
const READY_FALLBACK_MS = 1_500;

export type ReceiverState = "waiting" | "connected" | "reconnecting" | "ended";

export type ReceiverHandlers = {
  onState: (state: ReceiverState) => void;
  onError: (message: string) => void;
  onConnectionPath: (path: WebConnectionPath) => void;
  /** Called again with a new stream when media had to be renegotiated. */
  onStream: (stream: MediaStream, connection: RTCPeerConnection) => void;
};

export type WebReceiverSession = {
  /** Checks a possibly stale connection now, for wake-ups that timers may have missed. */
  recover: () => void;
  updateReceiverName: (name: string) => void;
  sendProfilerSample: (sample: StreamProfilerSample) => void;
  close: () => void;
};

/**
 * Keeps audio and signaling on separate lifetimes. Losing the socket only reopens the
 * socket; audio is renegotiated only when the media path itself is lost.
 */
export function startWebReceiver(
  payload: PairingLinkPayload,
  request: JoinRequest,
  handlers: ReceiverHandlers,
): WebReceiverSession {
  const join = { ...request };
  const iceServers = createIceServerSource(payload);
  const playbackSync = createPlaybackSyncState();
  let state: ReceiverState = "waiting";
  let transport: SignalTransport | null = null;
  let opening = false;
  let openedAt = 0;
  let liveAt = 0;
  let offeredAt = 0;
  let attempts = 0;
  let retryTimer: number | null = null;
  let readyTimer: number | null = null;
  let probeTimer: number | null = null;
  let readySent = false;
  let hasPlayed = false;
  let hasReportedFailure = false;
  let messages = Promise.resolve();
  /** The peer whose audio is attached; it keeps playing until a replacement delivers. */
  let playing: ReceiverPeer | null = null;
  let peer = openPeer();

  const send = (message: SignalClientMessage): void => transport?.send(message);
  /** A track arrives before its network path works, so attached audio alone is not enough. */
  const hasMedia = (): boolean => playing === peer && peer.isLive();
  const isEnded = (): boolean => state === "ended";

  void open();

  function setState(next: ReceiverState): void {
    if (state === next || isEnded()) return;
    state = next;
    handlers.onState(next);
  }

  function openPeer(): ReceiverPeer {
    const next = createReceiverPeer(request.deviceId, iceServers, {
      send: (message) => send(message),
      onStream: (stream) => {
        if (next !== peer) return;
        next.setBufferTarget(DEFAULT_JITTER_BUFFER_TARGET_MS);
        scheduleStreamDelivery(playbackSync, () => deliver(next, stream));
      },
      onLive: () => {
        liveAt = Date.now();
        announceMedia();
      },
      onLost: (reason) => {
        if (next === peer) loseMedia(reason);
      },
      onPath: (path) => {
        if (next === peer) handlers.onConnectionPath(path);
      },
    });
    return next;
  }

  function replacePeer(): void {
    const previous = peer;
    peer = openPeer();
    if (previous !== playing) previous.close();
  }

  function deliver(next: ReceiverPeer, stream: MediaStream): void {
    if (isEnded() || next !== peer) return;
    handlers.onStream(stream, next.connection);
    if (playing !== next) playing?.close();
    playing = next;
    announceMedia();
  }

  function announceMedia(): void {
    if (!hasMedia()) return;
    hasPlayed = true;
    setState("connected");
  }

  function loseMedia(reason: string): void {
    if (isEnded()) return;
    console.warn(`[eko] audio path lost: ${reason}`);
    if (!hasPlayed) {
      reportOnce("Couldn’t establish the audio connection. This network may block direct peer-to-peer media.");
    }
    if (liveAt && Date.now() - liveAt >= STABLE_AFTER_MS) attempts = 0;
    liveAt = 0;
    replacePeer();
    setState(hasPlayed ? "reconnecting" : "waiting");
    void rejoin();
  }

  /** The desktop only offers new audio to a device that left, so leave before asking again. */
  async function rejoin(): Promise<void> {
    const left = transport;
    transport = null;
    clearTimers();
    if (left) await leave(left.socket);
    scheduleOpen();
  }

  function scheduleOpen(): void {
    if (isEnded() || opening || transport || retryTimer !== null) return;
    const delay = RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length - 1)];
    retryTimer = window.setTimeout(() => void open(), delay);
  }

  async function open(): Promise<void> {
    if (isEnded() || opening || transport) return;
    clearTimers();
    opening = true;
    attempts += 1;
    try {
      if (!hasMedia()) iceServers.load().catch(() => undefined);
      const next = await createSignalTransport(payload, request.deviceId, hasMedia());
      if (isEnded()) {
        next.socket.close();
        return;
      }
      transport = next;
      openedAt = Date.now();
      hasReportedFailure = false;
      listen(next);
      askToJoin();
    } catch (error: unknown) {
      await explainUnreachable(error);
    } finally {
      opening = false;
    }
    scheduleOpen();
  }

  async function explainUnreachable(error: unknown): Promise<void> {
    console.warn(`[eko] signaling unavailable: ${formatError(error)}`);
    if (hasMedia()) return;
    if (payload.hosted) {
      try {
        // A browser socket cannot report "room not found"; this request can.
        await iceServers.refresh();
      } catch (reason: unknown) {
        if (reason instanceof RoomEndedError) {
          end(reason.message);
          return;
        }
      }
    }
    reportOnce(`Could not reach the desktop. ${formatError(error)}`);
    setState("reconnecting");
  }

  function listen(source: SignalTransport): void {
    source.socket.addEventListener("message", (event: MessageEvent<string>) => {
      if (transport !== source || isEnded()) return;
      if (probeTimer !== null) window.clearTimeout(probeTimer);
      probeTimer = null;
      receive(source, event.data);
    });
    source.socket.addEventListener("close", () => {
      if (transport === source) dropTransport();
    });
  }

  function dropTransport(): void {
    transport = null;
    clearTimers();
    if (Date.now() - openedAt >= STABLE_AFTER_MS) attempts = 0;
    scheduleOpen();
  }

  function askToJoin(): void {
    readySent = false;
    // Without "resume" the desktop starts fresh audio, which would interrupt what still plays.
    send({ kind: "joinRequest", request: hasMedia() ? { ...join, resume: true } : join });
    if (hasMedia()) return;
    void calibrateClock(send, playbackSync).catch((error: unknown) => {
      console.warn(`[eko] clock calibration failed: ${formatError(error)}`);
    });
  }

  function sendReady(): void {
    if (readyTimer !== null) window.clearTimeout(readyTimer);
    readyTimer = null;
    if (readySent) return;
    readySent = true;
    send({ kind: "receiverReady", deviceId: request.deviceId });
  }

  function receive(source: SignalTransport, data: string): void {
    let text = data;
    if (source.hosted) {
      const relay = parseRelayMessage(data);
      if (relay?.type === "hostConnected") askToJoin();
      else if (relay?.type === "roomClosed") end("This stream has ended on the desktop.");
      else if (relay?.type === "error") handlers.onError(relay.message);
      if (relay?.type !== "signal") return;
      text = JSON.stringify(relay.payload);
    }
    const message = parseServerMessage(text);
    if (!message) return;
    messages = messages
      .then(() => (isEnded() ? undefined : handle(message)))
      .catch((error: unknown) => {
        console.error(`[eko] signaling message failed: ${formatError(error)}`);
        if (!hasMedia()) loseMedia(formatError(error));
      });
  }

  async function handle(message: SignalServerMessage): Promise<void> {
    switch (message.kind) {
      case "clockSyncResponse":
        if (
          message.clientSentAtMs !== null &&
          message.serverReceivedAtMs !== null &&
          message.serverSentAtMs !== null
        ) {
          resolveClockSample(
            playbackSync,
            {
              ...message,
              clientSentAtMs: message.clientSentAtMs,
              serverReceivedAtMs: message.serverReceivedAtMs,
              serverSentAtMs: message.serverSentAtMs,
            },
            Date.now(),
          );
        }
        return;
      case "playbackSchedule":
        if (message.playAtServerMs !== null) {
          playbackSync.playAtLocalMs = fallbackPlaybackTime(playbackSync, message.playAtServerMs);
          peer.setBufferTarget(message.jitterBufferTargetMs);
          scheduleStreamDelivery(playbackSync);
        }
        return;
      case "approvalWaiting":
        if (!hasMedia()) setState("waiting");
        return;
      case "joinRejected":
        end(`The desktop rejected this receiver: ${message.reason}`);
        return;
      case "permissionChanged":
        if (message.state === "denied") end("The desktop denied this receiver.");
        else if (message.state === "disconnected") end("The desktop disconnected this receiver.");
        else if (message.state === "connecting" && !readySent) {
          readyTimer ??= window.setTimeout(sendReady, READY_FALLBACK_MS);
        } else if (message.state === "connected" && !hasMedia() && !peer.isUsed()) {
          // The desktop still counts the audio we lost as connected.
          void rejoin();
        }
        return;
      case "webRtcReady":
        sendReady();
        return;
      case "hostOffer":
        sendReady();
        offeredAt = Date.now();
        if (peer.isUsed()) replacePeer();
        await peer.accept(message.description.sdp);
        return;
      case "hostIceCandidate":
        await peer.addHostCandidate(message.candidate);
        return;
      case "error":
        handlers.onError(message.message);
    }
  }

  function reportOnce(message: string): void {
    if (hasReportedFailure) return;
    hasReportedFailure = true;
    handlers.onError(message);
  }

  function clearTimers(): void {
    for (const timer of [retryTimer, readyTimer, probeTimer]) {
      if (timer !== null) window.clearTimeout(timer);
    }
    retryTimer = null;
    readyTimer = null;
    probeTimer = null;
  }

  function stop(): void {
    state = "ended";
    clearTimers();
    clearPlaybackSync(playbackSync);
    transport?.socket.close(1000);
    transport = null;
    if (playing !== peer) playing?.close();
    peer.close();
  }

  function end(message: string): void {
    if (isEnded()) return;
    stop();
    handlers.onError(message);
    handlers.onState("ended");
  }

  return {
    recover: () => {
      if (isEnded()) return;
      attempts = 0;
      if (!transport) {
        void open();
        return;
      }
      if (!hasMedia() && peer.isUsed() && Date.now() - offeredAt > STALLED_AFTER_MS) {
        loseMedia("the last attempt stalled");
        return;
      }
      // The relay answers a ping without waking the room. A silent socket died while asleep.
      if (!transport.hosted || probeTimer !== null) return;
      const probed = transport;
      if (probed.socket.readyState === WebSocket.OPEN) probed.socket.send("ping");
      probeTimer = window.setTimeout(() => {
        if (transport !== probed) return;
        dropTransport();
        probed.socket.close();
      }, PROBE_TIMEOUT_MS);
    },
    sendProfilerSample: (sample) => send({ kind: "profilerSample", sample }),
    updateReceiverName: (name) => {
      join.deviceName = name;
      send({ kind: "updateReceiverName", deviceId: request.deviceId, name });
    },
    close: () => {
      if (!isEnded()) stop();
    },
  };
}

function leave(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, LEAVE_TIMEOUT_MS);
    socket.addEventListener(
      "close",
      () => {
        window.clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    socket.close(1000);
  });
}

function parseServerMessage(text: string): SignalServerMessage | null {
  try {
    const value: unknown = JSON.parse(text);
    return isServerMessage(value) ? value : null;
  } catch {
    return null;
  }
}

function isServerMessage(value: unknown): value is SignalServerMessage {
  return typeof value === "object" && value !== null && "kind" in value && typeof value.kind === "string";
}
