import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { hashSecret } from "../../relay/room";

describe("Eko room", () => {
  it("authenticates and routes opaque messages", async () => {
    const roomId = crypto.randomUUID();
    const hostToken = "h".repeat(64);
    const joinToken = "j".repeat(64);
    const room = env.ROOM.getByName(roomId);
    await room.initialize(roomId, await hashSecret(hostToken), await hashSecret(joinToken));

    const host = await openSocket(room);
    const receiver = await openSocket(room);
    host.send(JSON.stringify({ type: "hello", role: "host", token: hostToken }));
    receiver.send(
      JSON.stringify({ type: "hello", role: "receiver", token: joinToken, deviceId: "phone-1" }),
    );
    await expect(nextMessage(host)).resolves.toMatchObject({ type: "ready", role: "host" });
    await expect(nextMessage(receiver)).resolves.toMatchObject({ type: "ready", role: "receiver" });

    receiver.send(JSON.stringify({ type: "signal", payload: { kind: "answer", sdp: "test" } }));
    await expect(nextMessage(host)).resolves.toEqual({
      type: "signal",
      deviceId: "phone-1",
      payload: { kind: "answer", sdp: "test" },
    });
  });

  it("closes an abandoned room when its alarm runs", async () => {
    const roomId = crypto.randomUUID();
    const room = env.ROOM.getByName(roomId);
    await room.initialize(
      roomId,
      await hashSecret("h".repeat(64)),
      await hashSecret("j".repeat(64)),
    );
    await expect(runDurableObjectAlarm(room)).resolves.toBe(true);
    const response = await room.fetch("https://relay.test/socket", {
      headers: { Upgrade: "websocket" },
    });
    expect(response.status).toBe(404);
  });

  it("keeps a receiver that returns with its audio, and only reports one that never does", async () => {
    const { room, host, receiver } = await openRoom();
    receiver.socket.close(4000, "network lost");
    await settled(room);
    const returned = await joinRoom(room, { resume: true });
    host.send({ type: "signal", deviceId: "phone-1", payload: "still here" });
    await expect(returned.next()).resolves.toMatchObject({ payload: "still here" });
    expect(host.received).toEqual([]);

    returned.socket.close(4000, "network lost");
    await settled(room);
    await runDurableObjectAlarm(room);
    expect(host.received).toEqual([]);
    await runInDurableObject(room, async (_instance, state) => {
      await state.storage.put("departures", new Map([["phone-1", Date.now() - 1]]));
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    await runDurableObjectAlarm(room);
    await expect(host.next()).resolves.toEqual({ type: "peerLeft", deviceId: "phone-1" });
  });

  it("resets the host before a receiver without audio can ask to join again", async () => {
    const { room, host } = await openRoom();
    // The first socket is still open: a phone that changed networks looks like this.
    const returned = await joinRoom(room);
    returned.send({ type: "signal", payload: "join" });
    await expect(host.next()).resolves.toEqual({ type: "peerLeft", deviceId: "phone-1" });
    await expect(host.next()).resolves.toMatchObject({ type: "signal", payload: "join" });
    host.send({ type: "signal", deviceId: "phone-1", payload: "offer" });
    await expect(returned.next()).resolves.toMatchObject({ payload: "offer" });
    await settled(room);
    expect(host.received).toEqual([]);
  });

  it("reports a receiver that leaves on purpose at once", async () => {
    const { host, receiver } = await openRoom();
    receiver.socket.close(1000);
    await expect(host.next()).resolves.toEqual({ type: "peerLeft", deviceId: "phone-1" });
  });

  it("stays open when a replaced host socket finally closes", async () => {
    const { room, hostToken } = await openRoom();
    const replacement = await connect(room, { type: "hello", role: "host", token: hostToken });
    await settled(room);
    await expect(runDurableObjectAlarm(room)).resolves.toBe(false);
    const phone = await joinRoom(room, { deviceId: "phone-2" });
    phone.send({ type: "signal", payload: "hello" });
    await expect(replacement.next()).resolves.toMatchObject({ deviceId: "phone-2", payload: "hello" });
  });
});

const joinToken = "j".repeat(64);
type RoomStub = DurableObjectStub<import("../../relay/room").Room>;

async function openRoom() {
  const roomId = crypto.randomUUID();
  const hostToken = "h".repeat(64);
  const room = env.ROOM.getByName(roomId);
  await room.initialize(roomId, await hashSecret(hostToken), await hashSecret(joinToken));
  const host = await connect(room, { type: "hello", role: "host", token: hostToken });
  const receiver = await joinRoom(room);
  return { room, host, receiver, hostToken };
}

function joinRoom(room: RoomStub, hello: { deviceId?: string; resume?: true } = {}) {
  return connect(room, { type: "hello", role: "receiver", token: joinToken, deviceId: "phone-1", ...hello });
}

/** Connects, authenticates and queues every later message so none can be missed. */
async function connect(room: RoomStub, hello: object) {
  const socket = await openSocket(room);
  const received: Record<string, unknown>[] = [];
  const waiting: ((message: Record<string, unknown>) => void)[] = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as Record<string, unknown>;
    const waiter = waiting.shift();
    if (waiter) waiter(message);
    else received.push(message);
  });
  const next = (): Promise<Record<string, unknown>> => {
    const message = received.shift();
    return message ? Promise.resolve(message) : new Promise((resolve) => waiting.push(resolve));
  };
  const send = (message: object): void => socket.send(JSON.stringify(message));
  send(hello);
  await expect(next()).resolves.toMatchObject({ type: "ready" });
  return { socket, received, next, send };
}

/** Close events reach the room asynchronously. */
async function settled(room: RoomStub): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
  await runInDurableObject(room, () => undefined);
}

async function openSocket(room: RoomStub): Promise<WebSocket> {
  const response = await room.fetch("https://relay.test/socket", {
    headers: { Upgrade: "websocket" },
  });
  const socket = response.webSocket;
  if (!socket) {
    throw new Error("Room did not return a WebSocket");
  }
  socket.accept();
  return socket;
}

function nextMessage(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("Timed out waiting for relay message")),
      2_000,
    );
    socket.addEventListener(
      "message",
      (event) => {
        clearTimeout(timeout);
        try {
          resolve(JSON.parse(String(event.data)) as Record<string, unknown>);
        } catch (error) {
          reject(error);
        }
      },
      { once: true },
    );
  });
}
