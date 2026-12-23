import type { PairingLinkPayload } from "@shared/types/pairing-link";
import { formatError } from "@shared/utils/logger";

const REUSE_CREDENTIALS_MS = 30 * 60_000;
const REQUEST_TIMEOUT_MS = 5_000;
export const STUN_SERVERS: RTCIceServer[] = [
  { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] },
];

/** The relay no longer knows this room, so retrying cannot help. */
export class RoomEndedError extends Error {}

export type IceServerSource = {
  /** Reuses recent TURN credentials so a reconnect costs no extra request. */
  load: () => Promise<RTCIceServer[]>;
  /** Skips the cache, which also proves whether the room still exists. */
  refresh: () => Promise<RTCIceServer[]>;
};

export function createIceServerSource(payload: PairingLinkPayload): IceServerSource {
  let cached: Promise<RTCIceServer[]> | null = null;
  let requestedAt = 0;
  const refresh = (): Promise<RTCIceServer[]> => {
    const request = fetchIceServers(payload);
    cached = request;
    requestedAt = Date.now();
    request.catch(() => {
      if (cached === request) cached = null;
    });
    return request;
  };
  return {
    load: () => (cached && Date.now() - requestedAt < REUSE_CREDENTIALS_MS ? cached : refresh()),
    refresh,
  };
}

async function fetchIceServers(payload: PairingLinkPayload): Promise<RTCIceServer[]> {
  if (!payload.hosted) return STUN_SERVERS;

  const turnUrl = new URL(`/v1/rooms/${payload.hosted.roomId}/turn`, payload.hosted.clientUrl);
  let response: Response;
  try {
    response = await fetch(turnUrl, {
      headers: { Authorization: `Bearer ${payload.hosted.joinToken}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error: unknown) {
    throw new Error(`Could not reach hosted TURN: ${formatError(error)}`);
  }
  if (response.status === 404) throw new RoomEndedError("This stream has ended on the desktop.");
  if (!response.ok) {
    throw new Error(`Hosted TURN credentials were rejected (HTTP ${response.status}).`);
  }

  const body: unknown = await response.json();
  const iceServers = parseIceServers(body);
  if (iceServers.length === 0) {
    throw new Error("Hosted TURN returned no usable ICE servers.");
  }
  return iceServers;
}

function parseIceServers(value: unknown): RTCIceServer[] {
  if (!isRecord(value) || !Array.isArray(value.iceServers)) return [];
  return value.iceServers.flatMap((entry: unknown) => {
    if (!isRecord(entry)) return [];
    const urls = normalizeUrls(entry.urls);
    if (urls.length === 0) return [];
    const server: RTCIceServer = { urls };
    if (typeof entry.username === "string") server.username = entry.username;
    if (typeof entry.credential === "string") server.credential = entry.credential;
    return [server];
  });
}

function normalizeUrls(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((url): url is string => typeof url === "string") : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
