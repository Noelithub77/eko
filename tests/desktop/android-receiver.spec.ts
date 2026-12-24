import { expect, test, type Page } from "@playwright/test";

const fixture = `/@fs/${process.cwd()}/tests/desktop/receiver-fixture.html`;

test.use({
  permissions: ["camera"],
  launchOptions: {
    args: ["--use-fake-device-for-media-stream"],
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  },
});

async function open(page: Page, hosts = "nomarchy") {
  await page.setViewportSize({ width: 393, height: 852 });
  await page.goto(`${fixture}?hosts=${encodeURIComponent(hosts)}`);
}

function fire(page: Page, name: string) {
  return page.evaluate((event) => { window.dispatchEvent(new Event(event)); }, name);
}

async function listenTo(page: Page) {
  await open(page);
  await page.getByRole("button", { name: "nomarchy" }).click();
  await expect(page.getByRole("heading", { name: "Press Allow" })).toBeVisible();
  await fire(page, "fixture-connect");
  await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();
}

test("without a computer nearby only the scan shows", async ({ page }) => {
  await open(page, ",");
  await expect(page.getByText("Scan the code on your computer")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-calls", /find_nearby_hosts/);
  await expect(page.getByText("Nearby")).toHaveCount(0);
});

test("a nearby computer stays in reach while the camera fills the screen", async ({ page }, testInfo) => {
  await open(page);
  await page.getByRole("button", { name: "Allow camera" }).click();
  await expect(page.getByRole("heading", { name: "Scan the code" })).toBeInViewport({ ratio: 1 });
  await expect.poll(() => page.getByLabel("Camera").evaluate((video) => video instanceof HTMLVideoElement && video.videoWidth)).toBeGreaterThan(0);
  await page.waitForTimeout(700);
  await page.screenshot({ path: testInfo.outputPath("camera.png") });
  await page.getByRole("button", { name: "nomarchy" }).click();
  await expect(page.getByRole("heading", { name: "Press Allow" })).toBeVisible();
});

test("a side card comes forward before it can connect", async ({ page }) => {
  await open(page, "nomarchy,Living room PC");
  const second = page.getByRole("button", { name: "Living room PC" });
  // A locator click would scroll the card forward first.
  const edge = await second.boundingBox();
  if (!edge) throw new Error("The side card is not on the page");
  await page.mouse.click(edge.x + 8, edge.y + 60);
  await expect(second).toBeInViewport({ ratio: 1 });
  await expect(page.locator("html")).not.toHaveAttribute("data-calls", /start_native_receiver/);
  await second.click();
  await expect(page.locator("html")).toHaveAttribute("data-calls", /"port":13371/);
});

test("pausing keeps the connection and follows the notification controls", async ({ page }) => {
  await listenTo(page);
  await expect(page.getByText("48 ms delay")).toBeVisible();
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(page.getByText("Paused")).toBeVisible();
  await expect(page.locator("html")).not.toHaveAttribute("data-calls", /stop_native_receiver/);
  await fire(page, "fixture-notification-play");
  await expect(page.getByText("48 ms delay")).toBeVisible();
  await fire(page, "fixture-control-error");
  await page.getByRole("button", { name: "Pause" }).click();
  await expect(page.getByText("Could not change playback. Try again.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Pause" })).toBeEnabled();
  await page.getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByText("Scan the code on your computer")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-calls", /stop_native_receiver/);
});

test("a denied phone can ask the same computer again", async ({ page }) => {
  await listenTo(page);
  await fire(page, "fixture-deny");
  await expect(page.getByRole("heading", { name: "Not allowed" })).toBeVisible();
  await page.getByRole("button", { name: "Ask again" }).click();
  await expect(page.getByRole("heading", { name: "Press Allow" })).toBeVisible();
});
