import { expect, test, type Page } from "@playwright/test";
import { openReceiver, realAudio, startFakeDesktop } from "./fake-desktop";

type PhoneWindow = Window & { backgroundLoop?: HTMLAudioElement };

test.use(realAudio);

/** Lets a test play the phone: pausing the silent loop is what a call or screen policy does. */
async function exposeBackgroundLoop(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const Native = window.Audio;
    window.Audio = class extends Native {
      constructor(source?: string) {
        super(source);
        (window as PhoneWindow).backgroundLoop = this;
      }
    };
  });
}

const phonePauses = (page: Page) => page.evaluate(() => (window as PhoneWindow).backgroundLoop?.pause());
const phoneResumes = (page: Page) => page.evaluate(() => (window as PhoneWindow).backgroundLoop?.play());
const loopIsPlaying = (page: Page) => page.evaluate(() => (window as PhoneWindow).backgroundLoop?.paused === false);

const audio = (page: Page) => page.evaluate(() => {
  const element = document.querySelector("audio");
  const stream = element?.srcObject instanceof MediaStream ? element.srcObject : null;
  return {
    trackId: stream?.getAudioTracks()[0]?.id ?? null,
    audible: Boolean(element && !element.paused && !element.muted),
    time: element?.currentTime ?? 0,
  };
});

async function listen(page: Page) {
  await exposeBackgroundLoop(page);
  const desktop = await startFakeDesktop(page);
  await openReceiver(page);
  await page.locator("body").click();
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeEnabled({ timeout: 10_000 });
  await expect.poll(async () => (await audio(page)).time).toBeGreaterThan(0);
  return desktop;
}

test("a scan asks the desktop by itself, and one tap starts sound the browser held back", async ({ page }) => {
  await exposeBackgroundLoop(page);
  // Playwright's own commands count as taps in Chromium, so the test applies the phone's rule itself.
  await page.addInitScript(() => {
    let isTapped = false;
    window.addEventListener("click", () => { isTapped = true; }, { capture: true });
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      if (isTapped) return play.call(this);
      return Promise.reject(new DOMException("play() needs a tap", "NotAllowedError"));
    };
  });
  const desktop = await startFakeDesktop(page);
  await openReceiver(page);
  const listenButton = page.getByRole("button", { name: "Tap to listen" });
  await expect(listenButton).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("Audio playback failed")).toHaveCount(0);
  await listenButton.click();
  await expect.poll(async () => (await audio(page)).audible).toBe(true);
  expect(await loopIsPlaying(page)).toBe(true);
  await expect(listenButton).toHaveCount(0);
  expect(desktop.joins).toHaveLength(1);
});

test("losing signaling never interrupts the audio", async ({ page }) => {
  const desktop = await listen(page);
  const before = await audio(page);
  await desktop.dropSignaling();
  await expect.poll(() => desktop.joins.length).toBe(2);
  expect(desktop.joins.map((join) => join.resume)).toEqual([false, true]);
  await expect.poll(async () => (await audio(page)).time).toBeGreaterThan(before.time + 0.5);
  expect(await audio(page)).toMatchObject({ trackId: before.trackId, audible: true });
  await expect(page.getByText("Reconnecting")).toHaveCount(0);
});

test("losing the audio path brings new audio without a tap", async ({ page }) => {
  test.setTimeout(45_000);
  const desktop = await listen(page);
  const before = await audio(page);
  await desktop.dropAudio();
  await expect.poll(() => desktop.joins.length, { timeout: 20_000 }).toBe(2);
  expect(desktop.joins[1]?.resume).toBe(false);
  await expect.poll(async () => (await audio(page)).trackId, { timeout: 10_000 }).not.toBe(before.trackId);
  await expect.poll(async () => (await audio(page)).audible).toBe(true);
  expect(await loopIsPlaying(page)).toBe(true);
});

test("a phone interruption silences the stream until the phone gives audio back", async ({ page }) => {
  await listen(page);
  expect(await loopIsPlaying(page)).toBe(true);
  await phonePauses(page);
  await expect.poll(async () => (await audio(page)).audible).toBe(false);
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeEnabled();
  await phoneResumes(page);
  await expect.poll(async () => (await audio(page)).audible).toBe(true);
});

test("waking up never overrides a pause the user chose", async ({ page }) => {
  const desktop = await listen(page);
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await desktop.dropAudio();
  await page.evaluate(() => {
    document.dispatchEvent(new Event("resume"));
    window.dispatchEvent(new Event("online"));
  });
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeEnabled();
  expect(await audio(page)).toMatchObject({ audible: false });
  expect(await loopIsPlaying(page)).toBe(false);
});

test("waking up replaces an attempt that stalled while the phone slept", async ({ page }) => {
  await exposeBackgroundLoop(page);
  const desktop = await startFakeDesktop(page);
  desktop.offers.withhold = true;
  await openReceiver(page);
  await expect.poll(() => desktop.joins.length).toBe(1);
  await page.waitForTimeout(3_500);
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeDisabled();
  desktop.offers.withhold = false;
  await page.evaluate(() => document.dispatchEvent(new Event("resume")));
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeEnabled({ timeout: 3_000 });
  expect(desktop.joins).toHaveLength(2);
});

test("lock-screen controls stay registered while reconnecting", async ({ page }) => {
  await page.addInitScript(() => {
    const states: string[] = [];
    const handlers = new Map<string, MediaSessionActionHandler>();
    const publish = () => { document.documentElement.dataset.media = JSON.stringify({ states, actions: [...handlers.keys()] }); };
    Object.defineProperty(navigator, "mediaSession", { value: {
      metadata: null,
      set playbackState(value: string) { states.push(value); publish(); },
      setPositionState() {},
      setActionHandler(action: string, handler: MediaSessionActionHandler | null) {
        if (handler) handlers.set(action, handler);
        else handlers.delete(action);
        publish();
      },
    } });
    window.addEventListener("lock-screen", (event) => {
      if (event instanceof CustomEvent) handlers.get(event.detail)?.({ action: event.detail });
    });
  });
  const tap = (action: string) => page.evaluate((detail) => window.dispatchEvent(new CustomEvent("lock-screen", { detail })), action);
  const media = async (): Promise<{ states: string[]; actions: string[] }> => JSON.parse(await page.locator("html").getAttribute("data-media") ?? "{}");
  const desktop = await listen(page);
  const playingFrom = (await media()).states.lastIndexOf("none");
  await tap("pause");
  await expect.poll(async () => (await audio(page)).audible).toBe(false);
  await tap("play");
  await expect.poll(async () => (await audio(page)).audible).toBe(true);
  await desktop.dropSignaling();
  await expect.poll(() => desktop.joins.length).toBe(2);
  const { states, actions } = await media();
  expect(states.lastIndexOf("none")).toBe(playingFrom);
  expect(actions).toEqual(["play", "pause", "stop"]);
  await tap("stop");
  await expect(page.getByRole("button", { name: "Listen again" })).toBeVisible();
});

test("partial media APIs cannot break playback", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "audioSession", { value: { set type(_value: string) { throw new Error("unsupported"); } } });
    Object.defineProperty(window, "MediaMetadata", { value: undefined });
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await listen(page);
  await page.evaluate(() => document.dispatchEvent(new Event("resume")));
  expect(await audio(page)).toMatchObject({ audible: true });
  expect(errors).toEqual([]);
});

test("a hidden page keeps asking until the desktop answers, then respects a rejection", async ({ page }) => {
  await page.clock.install();
  let attempts = 0;
  await page.routeWebSocket("ws://127.0.0.1:44009/eko", (socket) => {
    attempts += 1;
    if (attempts < 3) void socket.close();
    else socket.onMessage((message) => {
      if (String(message).includes('"joinRequest"')) socket.send(JSON.stringify({ kind: "joinRejected", reason: "Fixture denied" }));
    });
  });
  await openReceiver(page);
  await page.evaluate(() => Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" }));
  for (let step = 0; step < 10 && attempts < 3; step += 1) await page.clock.runFor(1_000);
  await expect(page.getByText(/desktop rejected this receiver/)).toBeVisible();
  await page.clock.runFor(60_000);
  expect(attempts).toBe(3);
});
