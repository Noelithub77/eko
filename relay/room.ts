import { DurableObject } from "cloudflare:workers";
import {
  relayClientMessageSchema,
  type RelayClientMessage,
  type RelayServerMessage,
} from "./protocol";
import { generateTurnCredentials } from "./turn";

const RECONNECT_GRACE_MS = 60_000;
const MAX_RECEIVERS = 10;
const MAX_MESSAGE_BYTES = 64 * 1024;

type RoomRecord = {
  roomId: string;
  hostTokenHash: string;
  joinTokenHash: string;
};

/** Receivers the host still counts as present, with the time it must be told they left. */
type Departures = Map<string, number>;

type ConnectionInfo = {
  role: "pending" | "host" | "receiver";
  clientIp: string;
  deviceId?: string;
};

export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async initialize(roomId: string, hostTokenHash: string, joinTokenHash: string): Promise<void> {
    const existing = await this.ctx.storage.get<RoomRecord>("room");
    if (existing) {
      throw new Error("Room already exists");
    }

    await this.ctx.storage.put("room", {
      roomId,
      hostTokenHash,
      joinTokenHash,
    } satisfies RoomRecord);
    await this.ctx.storage.setAlarm(Date.now() + RECONNECT_GRACE_MS);
  }

  async fetch(request: Request): Promise<Response> {
    const requestUrl = new URL(request.url);
    if (request.method === "GET" && requestUrl.pathname.endsWith("/turn")) {
      return this.handleTurnRequest(request);
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    if (!(await this.ctx.storage.get<RoomRecord>("room"))) {
      return new Response("Room not found", { status: 404 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.serializeAttachment({
      role: "pending",
      clientIp: request.headers.get("x-eko-client-ip") ?? "unknown",
    } satisfies ConnectionInfo);
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleTurnRequest(request: Request): Promise<Response> {
    const room = await this.ctx.storage.get<RoomRecord>("room");
    if (!room) {
      return new Response("Room not found", { status: 404 });
    }

    const token = readBearerToken(request.headers.get("Authorization"));
    if (!token) {
      return new Response("Authorization required", { status: 401 });
    }
    const authorized = await Promise.all([
      sameSecret(token, room.hostTokenHash),
      sameSecret(token, room.joinTokenHash),
    ]);
    if (!authorized.some(Boolean)) {
      return new Response("Invalid room token", { status: 401 });
    }

    try {
      const iceServers = await generateTurnCredentials(this.env);
      return Response.json({ iceServers }, { headers: { "Cache-Control": "no-store" } });
    } catch (error: unknown) {
      console.error("TURN credential request failed", error);
      return new Response("Hosted TURN is unavailable", { status: 503 });
    }
  }

  async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== "string" || new TextEncoder().encode(raw).byteLength > MAX_MESSAGE_BYTES) {
      socket.close(1009, "Message too large");
      return;
    }

    const connection = this.connection(socket);
    const rate = await this.env.SOCKET_MESSAGE_LIMIT.limit({
      key: `${this.ctx.id}:${connection.deviceId ?? connection.clientIp}`,
    });
    if (!rate.success) {
      socket.close(1013, "Message rate exceeded");
      return;
    }

    const message = parseMessage(raw);
    if (!message) {
      socket.close(1008, "Invalid message");
      return;
    }

    if (connection.role === "pending") {
      await this.authenticate(socket, connection, message);
      return;
    }

    await this.route(socket, connection, message);
  }

  async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    socket.close();
    if (!(await this.ctx.storage.get<RoomRecord>("room"))) return;
    const connection = this.connection(socket);
    if (connection.role === "host") {
      if (this.openSocket("host")) return;
      await this.ctx.storage.setAlarm(Date.now() + RECONNECT_GRACE_MS);
      this.broadcast({ type: "hostReconnecting" }, socket);
    } else if (connection.role === "receiver" && connection.deviceId) {
      // A newer socket for this device already settled what the host should know.
      if (this.openSocket("receiver", connection.deviceId)) return;
      // Audio does not need this socket, so a dropped one gets time to come back.
      await this.depart(connection.deviceId, leftOnPurpose(code) ? 0 : RECONNECT_GRACE_MS);
    }
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    socket.close(1011, "WebSocket error");
  }

  async alarm(): Promise<void> {
    if (this.openSocket("host")) await this.reportDepartures();
    else await this.closeRoom("Host did not reconnect");
  }

  private async depart(deviceId: string, graceMs: number): Promise<void> {
    const departures = await this.departures();
    departures.set(deviceId, Date.now() + graceMs);
    await this.ctx.storage.put("departures", departures);
    if (this.openSocket("host")) await this.reportDepartures();
  }

  /** Tells the host about every receiver whose time is up. Without a host the alarm closes the room. */
  private async reportDepartures(): Promise<void> {
    const departures = await this.departures();
    for (const [deviceId, deadline] of departures) {
      if (deadline > Date.now()) continue;
      departures.delete(deviceId);
      this.sendTo("host", { type: "peerLeft", deviceId });
    }
    if (departures.size === 0) {
      await this.ctx.storage.delete("departures");
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.put("departures", departures);
    await this.ctx.storage.setAlarm(Math.min(...departures.values()));
  }

  private async departures(): Promise<Departures> {
    return (await this.ctx.storage.get<Departures>("departures")) ?? new Map();
  }

  private async authenticate(
    socket: WebSocket,
    connection: ConnectionInfo,
    message: RelayClientMessage,
  ): Promise<void> {
    const room = await this.ctx.storage.get<RoomRecord>("room");
    if (!room || message.type !== "hello") {
      socket.close(1008, "Authentication required");
      return;
    }

    if (message.role === "host") {
      if (!(await sameSecret(message.token, room.hostTokenHash))) {
        socket.close(1008, "Invalid host token");
        return;
      }
      for (const existing of this.ctx.getWebSockets()) {
        if (existing !== socket && this.connection(existing).role === "host") {
          existing.close(1000, "Host connected elsewhere");
        }
      }
      socket.serializeAttachment({ ...connection, role: "host" } satisfies ConnectionInfo);
      this.send(socket, { type: "ready", role: "host" });
      await this.reportDepartures();
      this.broadcast({ type: "hostConnected" }, socket);
      return;
    }

    const joinRate = await this.env.ROOM_JOIN_LIMIT.limit({
      key: `${room.roomId}:${connection.clientIp}`,
    });
    if (!joinRate.success || !(await sameSecret(message.token, room.joinTokenHash))) {
      socket.close(1008, "Invalid receiver token");
      return;
    }
    const { deviceId } = message;
    const others = new Set<string>();
    const replaced: WebSocket[] = [];
    for (const candidate of this.ctx.getWebSockets()) {
      const info = this.connection(candidate);
      if (info.role !== "receiver" || !info.deviceId || candidate.readyState !== WebSocket.OPEN) continue;
      if (info.deviceId === deviceId) replaced.push(candidate);
      else others.add(info.deviceId);
    }
    if (others.size >= MAX_RECEIVERS) {
      socket.close(1013, "Room is full");
      return;
    }
    socket.serializeAttachment({ ...connection, role: "receiver", deviceId } satisfies ConnectionInfo);
    for (const existing of replaced) existing.close(1000, "Receiver reconnected");

    const departures = await this.departures();
    if (message.resume) {
      if (departures.delete(deviceId)) await this.ctx.storage.put("departures", departures);
    } else if (replaced.length > 0 || departures.has(deviceId)) {
      // It came back without its audio, so the host must reset before this device asks to join.
      await this.depart(deviceId, 0);
    }
    this.send(socket, { type: "ready", role: "receiver" });
  }

  private async route(
    socket: WebSocket,
    connection: ConnectionInfo,
    message: RelayClientMessage,
  ): Promise<void> {
    if (connection.role === "host") {
      if (message.type === "closeRoom") {
        await this.closeRoom("Desktop stopped streaming");
        return;
      }
      if (message.type !== "signal" || !("deviceId" in message)) {
        socket.close(1008, "Host signal required");
        return;
      }
      this.sendTo(
        "receiver",
        { type: "signal", deviceId: message.deviceId, payload: message.payload },
        message.deviceId,
      );
      return;
    }

    if (message.type !== "signal" || "deviceId" in message || !connection.deviceId) {
      socket.close(1008, "Receiver signal required");
      return;
    }
    this.sendTo("host", { type: "signal", deviceId: connection.deviceId, payload: message.payload });
  }

  private async closeRoom(reason: string): Promise<void> {
    this.broadcast({ type: "roomClosed" });
    for (const socket of this.ctx.getWebSockets()) {
      socket.close(1001, reason);
    }
    await this.ctx.storage.deleteAll();
  }

  private connection(socket: WebSocket): ConnectionInfo {
    const value: unknown = socket.deserializeAttachment();
    if (isConnectionInfo(value)) {
      return value;
    }
    return { role: "pending", clientIp: "unknown" };
  }

  /** Replaced sockets stay listed while they close, and sending to one throws. */
  private openSocket(role: "host" | "receiver", deviceId?: string): WebSocket | undefined {
    return this.ctx.getWebSockets().find((socket) => {
      const info = this.connection(socket);
      return socket.readyState === WebSocket.OPEN && info.role === role && info.deviceId === deviceId;
    });
  }

  private send(socket: WebSocket, message: RelayServerMessage): void {
    socket.send(JSON.stringify(message));
  }

  private sendTo(role: "host" | "receiver", message: RelayServerMessage, deviceId?: string): void {
    const socket = this.openSocket(role, deviceId);
    if (socket) this.send(socket, message);
  }

  private broadcast(message: RelayServerMessage, excluded?: WebSocket): void {
    for (const socket of this.ctx.getWebSockets()) {
      if (
        socket !== excluded &&
        socket.readyState === WebSocket.OPEN &&
        this.connection(socket).role !== "pending"
      ) {
        this.send(socket, message);
      }
    }
  }
}

/** Close codes a browser or app sends when the listener leaves, unlike a lost network. */
function leftOnPurpose(code: number): boolean {
  return code === 1000 || code === 1001 || code === 1005;
}

function parseMessage(raw: string): RelayClientMessage | null {
  try {
    const value: unknown = JSON.parse(raw);
    const result = relayClientMessageSchema.safeParse(value);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function isConnectionInfo(value: unknown): value is ConnectionInfo {
  if (typeof value !== "object" || value === null || !("role" in value) || !("clientIp" in value)) {
    return false;
  }
  const info = value as { role: unknown; clientIp: unknown; deviceId?: unknown };
  return (
    (info.role === "pending" || info.role === "host" || info.role === "receiver") &&
    typeof info.clientIp === "string" &&
    (info.deviceId === undefined || typeof info.deviceId === "string")
  );
}

async function sameSecret(secret: string, expectedHash: string): Promise<boolean> {
  const [provided, expected] = await Promise.all([
    hashSecret(secret),
    Promise.resolve(expectedHash),
  ]);
  const encoder = new TextEncoder();
  return crypto.subtle.timingSafeEqual(encoder.encode(provided), encoder.encode(expected));
}

function readBearerToken(value: string | null): string | null {
  if (!value?.startsWith("Bearer ")) {
    return null;
  }
  const token = value.slice("Bearer ".length).trim();
  return token.length > 0 ? token : null;
}

export async function hashSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
