import { expect, test, type Page } from "@playwright/test";
import { openReceiver, realAudio, startFakeDesktop } from "./fake-desktop";

test.use(realAudio);

const playback = (page: Page) => page.evaluate(() => {
  const audio = document.querySelector("audio");
  if (!audio) throw new Error("Receiver audio element is missing");
  return {
    time: audio.currentTime,
    muted: audio.muted,
    consuming: !audio.paused && audio.srcObject instanceof MediaStream && audio.srcObject.getAudioTracks()[0].enabled,
    disconnected: audio.srcObject === null && audio.paused,
  };
});

test("web pause keeps consuming live audio and resumes without a backlog", async ({ page }) => {
  const desktop = await startFakeDesktop(page);
  await openReceiver(page);
  await page.getByRole("button", { name: "Ask desktop" }).click();
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeEnabled({ timeout: 10_000 });
  await expect.poll(async () => (await playback(page)).time).toBeGreaterThan(0);

  for (let cycle = 0; cycle < 2; cycle += 1) {
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await expect.poll(() => playback(page)).toMatchObject({ muted: true, consuming: true });
    const pausedAt = (await playback(page)).time;
    await expect.poll(async () => (await playback(page)).time).toBeGreaterThan(pausedAt + 1);
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await expect.poll(async () => (await playback(page)).muted).toBe(false);
  }
  expect(desktop.joins).toHaveLength(1);
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect.poll(async () => (await playback(page)).disconnected).toBe(true);
});
