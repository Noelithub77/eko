import type { SignalClientMessage } from "@shared/bindings/tauri";

const CLOCK_SYNC_SAMPLE_COUNT = 3;
const CLOCK_SYNC_TIMEOUT_MS = 500;
const FALLBACK_START_DELAY_MS = 40;

type ClockSample = {
  offsetMs: number;
  roundTripMs: number;
};

type PendingClockRequest = {
  timeoutId: number;
  resolve: (sample: ClockSample | null) => void;
};

export type PlaybackSyncState = {
  serverOffsetMs: number;
  hasServerOffset: boolean;
  pendingClockRequests: Map<string, PendingClockRequest>;
  pendingDelivery: (() => void) | null;
  playAtLocalMs: number | null;
  playbackTimerId: number | null;
};

type ValidClockSyncResponse = {
  kind: "clockSyncResponse";
  requestId: string;
  clientSentAtMs: number;
  serverReceivedAtMs: number;
  serverSentAtMs: number;
};

type SignalSender = (message: SignalClientMessage) => void;

export function createPlaybackSyncState(): PlaybackSyncState {
  return {
    serverOffsetMs: 0,
    hasServerOffset: false,
    pendingClockRequests: new Map(),
    pendingDelivery: null,
    playAtLocalMs: null,
    playbackTimerId: null,
  };
}

export async function calibrateClock(send: SignalSender, state: PlaybackSyncState): Promise<void> {
  const samples: ClockSample[] = [];
  for (let index = 0; index < CLOCK_SYNC_SAMPLE_COUNT; index += 1) {
    const sample = await measureClock(send, state);
    if (sample) {
      samples.push(sample);
    }
  }
  const best = samples.sort((left, right) => left.roundTripMs - right.roundTripMs)[0];
  if (best) {
    state.serverOffsetMs = best.offsetMs;
    state.hasServerOffset = true;
  }
}

export function resolveClockSample(
  state: PlaybackSyncState,
  message: ValidClockSyncResponse,
  clientReceivedAtMs: number,
): void {
  const pending = state.pendingClockRequests.get(message.requestId);
  if (!pending) {
    return;
  }
  window.clearTimeout(pending.timeoutId);
  state.pendingClockRequests.delete(message.requestId);
  const serverProcessingMs = message.serverSentAtMs - message.serverReceivedAtMs;
  const roundTripMs = Math.max(0, clientReceivedAtMs - message.clientSentAtMs - serverProcessingMs);
  const offsetMs =
    (message.serverReceivedAtMs -
      message.clientSentAtMs +
      message.serverSentAtMs -
      clientReceivedAtMs) /
    2;
  pending.resolve({ offsetMs, roundTripMs });
}

/** Starts a stream at the desktop's shared start time, or shortly after it arrives. */
export function scheduleStreamDelivery(state: PlaybackSyncState, deliver?: () => void): void {
  if (deliver) state.pendingDelivery = deliver;
  if (!state.pendingDelivery) return;
  if (state.playbackTimerId !== null) {
    window.clearTimeout(state.playbackTimerId);
  }
  const delayMs =
    state.playAtLocalMs === null
      ? FALLBACK_START_DELAY_MS
      : Math.max(0, state.playAtLocalMs - Date.now());
  state.playbackTimerId = window.setTimeout(() => {
    const pending = state.pendingDelivery;
    state.pendingDelivery = null;
    state.playbackTimerId = null;
    pending?.();
  }, delayMs);
}

export function clearPlaybackSync(state: PlaybackSyncState): void {
  if (state.playbackTimerId !== null) {
    window.clearTimeout(state.playbackTimerId);
    state.playbackTimerId = null;
  }
  for (const pending of state.pendingClockRequests.values()) {
    window.clearTimeout(pending.timeoutId);
    pending.resolve(null);
  }
  state.pendingClockRequests.clear();
  state.pendingDelivery = null;
}

export function fallbackPlaybackTime(state: PlaybackSyncState, serverTimeMs: number): number {
  return state.hasServerOffset
    ? serverTimeMs - state.serverOffsetMs
    : Date.now() + FALLBACK_START_DELAY_MS;
}

function measureClock(send: SignalSender, state: PlaybackSyncState): Promise<ClockSample | null> {
  return new Promise((resolve) => {
    const requestId = createRequestId();
    const clientSentAtMs = Date.now();
    const timeoutId = window.setTimeout(() => {
      state.pendingClockRequests.delete(requestId);
      resolve(null);
    }, CLOCK_SYNC_TIMEOUT_MS);
    state.pendingClockRequests.set(requestId, { timeoutId, resolve });
    send({ kind: "clockSyncRequest", requestId, clientSentAtMs });
  });
}

function createRequestId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `clock-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
