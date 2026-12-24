import { execFileSync, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { _android as android, chromium } from "@playwright/test";
import { createHostInbox, createRoom, delay, finishBrowserHost, openSocket, sendToReceiver, startBrowserHost } from "../../scripts/hosted-test-host.mjs";

/**
 * Listens on a real Android phone or emulator, from the scan to the disconnect.
 * Only the camera picture and the computer are stand-ins.
 *
 *   node tests/android/listen.mjs path/to/debug.apk
 */
const APP = "com.allpyq.eko";
const ACTIVITY = `${APP}/com.codialo.eko.MainActivity`;
const SCREEN_OFF_MS = 60_000;
const DELAY_MS = 48;
const shots = process.env.EKO_SHOTS ?? "test-results/android";
const relayUrl = process.env.EKO_RELAY_URL ?? "https://eko.allpyq.in";
const apk = process.argv[2];

mkdirSync(shots, { recursive: true });
if (apk) adb("install", "-r", apk);
adb("shell", "pm", "grant", APP, "android.permission.CAMERA");
adb("logcat", "-c");
// A slow emulator covers the screen with complaints about its own launcher.
adb("shell", "settings", "put", "global", "hide_error_dialogs", "1");
adb("shell", "am", "force-stop", APP);
adb("shell", "am", "start", "-n", ACTIVITY);

const room = await createRoom(relayUrl);
const host = await openSocket(room.socketUrl);
const inbox = createHostInbox(host);
const browser = await chromium.launch({
  executablePath: process.env.EKO_CHROMIUM_PATH ?? "/usr/bin/chromium",
  // The phone cannot look up the names Chromium would hide its addresses behind.
  args: ["--autoplay-policy=no-user-gesture-required", "--disable-features=WebRtcHideLocalIpsWithMdns"],
});
const [device] = await android.devices();
if (!device) throw new Error("No Android device is connected");

try {
  host.send(JSON.stringify({ type: "hello", role: "host", token: room.hostToken }));
  await inbox.waitForControl("ready");
  const page = await (await device.webView({ pkg: APP })).page();
  page.setDefaultTimeout(20_000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const shot = async (name) => { await device.screenshot({ path: `${shots}/${name}.png` }); };

  await button("Allow camera").waitFor();
  await shot("1-connect");
  await button("Privacy").click();
  await waitForApp(false);
  adb("shell", "am", "start", "-n", ACTIVITY);
  await waitForApp(true);
  const pairing = new URLSearchParams({ v: "1", h: "192.168.1.20", p: "13370", r: room.roomId, t: room.joinToken });
  const code = qrRows(`${room.clientUrl}#${pairing}`);
  await page.evaluate(showToCamera, damaged(code));
  await button("Allow camera").click();
  await page.getByRole("heading", { name: "Scan the code", exact: true }).waitFor();
  await delay(3_000);
  await shot("1-scan");
  await page.evaluate(showToCamera, code);

  const join = await inbox.waitForSignal("joinRequest");
  const { deviceId } = join;
  const send = (payload) => sendToReceiver(host, deviceId, payload);
  console.log("scanned, asked to join as", join.payload.request.deviceName);
  const session = { status: "running", roomId: room.roomId, token: null, host: null, port: null, lanDiscoveryEnabled: true, devices: [], metrics: [], events: [] };
  send({ kind: "approvalWaiting", deviceId, session });
  await page.getByRole("heading", { name: "Press Allow" }).waitFor();
  await shot("2-allow");

  send({ kind: "permissionChanged", deviceId, state: "connecting", session });
  send({ kind: "webRtcReady", deviceId });
  await inbox.waitForSignal("receiverReady");
  const hostPage = await browser.newPage();
  await hostPage.exposeFunction("sendEkoHostSignal", send);
  await startBrowserHost(hostPage, deviceId);
  await finishBrowserHost(hostPage, inbox);
  await button("Pause").waitFor();

  const first = await newestSample(inbox);
  if (first.payload.wantsDelay !== true) throw new Error("The phone did not ask for its delay");
  send({ kind: "receiverDelay", latencyMs: DELAY_MS });
  await page.getByText(`${DELAY_MS} ms`).waitFor();
  await shot("3-listening");
  await recordBackground(shot);

  adb("shell", "input", "keyevent", "KEYCODE_SLEEP");
  await newestSample(inbox);
  await delay(SCREEN_OFF_MS);
  const samples = inbox.takeSignals("profilerSample").map((message) => message.payload.sample);
  // Each sample counts the packets since the one before.
  const packets = samples.reduce((sum, sample) => sum + sample.packetsReceived, 0);
  const lastHeard = Date.now() - samples.at(-1)?.createdAtMs;
  const seconds = SCREEN_OFF_MS / 1000;
  console.log(`screen off for ${seconds} s: ${packets} packets in ${samples.length} reports, ${samples.at(-1)?.bufferMs} ms buffered`);
  // Opus sends 50 packets a second. An emulator may lose some, a stopped app loses all.
  if (packets < seconds * 40 || !(lastHeard < 10_000)) throw new Error("The sound stopped with the screen off");

  adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
  adb("shell", "wm", "dismiss-keyguard");
  await button("Pause").click();
  await page.getByText("Paused").waitFor();
  await shot("5-paused");
  await button("Play").click();
  await button("Pause").waitFor();
  await button("Disconnect").click();
  await page.getByRole("heading", { name: "Scan the code", exact: true }).waitFor();
  console.log("paused, played and disconnected");

  const crashes = adb("logcat", "-b", "crash", "-d");
  if (crashes.includes(APP)) throw new Error(`eko crashed:\n${crashes}`);
  console.log("Android listening test passed");
} catch (error) {
  await device.screenshot({ path: `${shots}/failed.png` }).catch(() => undefined);
  console.error(adb("logcat", "-d", "-t", "4000").split("\n").filter((line) => /eko|AndroidRuntime|tauri/i.test(line)).slice(-80).join("\n"));
  throw error;
} finally {
  host.send(JSON.stringify({ type: "closeRoom" }));
  host.close();
  await browser.close();
  await device.close();
}

function adb(...args) {
  return execFileSync("adb", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

/** Google Play asks for a video of the sound going on behind other apps. */
async function recordBackground(shot) {
  const file = "/sdcard/background.mp4";
  const recorder = spawn("adb", ["shell", "screenrecord", "--bit-rate", "6000000", file]);
  const stopped = new Promise((resolve) => recorder.once("exit", resolve));
  await delay(5_000);
  adb("shell", "input", "keyevent", "KEYCODE_HOME");
  await delay(4_000);
  adb("shell", "cmd", "statusbar", "expand-notifications");
  await delay(5_000);
  await shot("4-notification");
  adb("shell", "cmd", "statusbar", "collapse");
  await delay(2_000);
  adb("shell", "am", "start", "-n", ACTIVITY);
  await waitForApp(true);
  await delay(4_000);
  adb("shell", "pkill", "-INT", "screenrecord");
  await stopped;
  await delay(1_000);
  adb("pull", file, `${shots}/background.mp4`);
}

/** Google Play requires the policy link to leave the app for a real page. */
async function waitForApp(isInFront) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const [resumed] = adb("shell", "dumpsys", "activity", "activities").match(/topResumedActivity=.*/) ?? [""];
    if (resumed && resumed.includes(APP) === isInFront) return;
    await delay(500);
  }
  throw new Error(isInFront ? "eko did not come back" : "The privacy link opened nothing");
}

/** Drops what came in so far, so a silent phone cannot pass with an old sample. */
async function newestSample(hostInbox) {
  hostInbox.takeSignals("profilerSample");
  return hostInbox.waitForSignal("profilerSample");
}

function qrRows(text) {
  const require = createRequire(createRequire(import.meta.url).resolve("@zxing/browser"));
  const { BarcodeFormat, QRCodeWriter } = require("@zxing/library");
  const matrix = new QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 0, 0, new Map());
  return Array.from({ length: matrix.getHeight() }, (_, y) => Array.from({ length: matrix.getWidth() }, (__, x) => matrix.get(x, y)));
}

/** Looks like a code, but cannot be read. It keeps the scan screen open for its picture. */
function damaged(rows) {
  return rows.map((row, y) => row.map((isDark, x) => (y > 14 && y < rows.length - 14 && (x + y) % 2 ? !isDark : isDark)));
}

/** Runs in the app: the camera sees the computer with the light code eko draws. */
function showToCamera(rows) {
  const isStarted = Boolean(window.ekoCameraRows);
  window.ekoCameraRows = rows;
  if (isStarted) return;
  const canvas = document.createElement("canvas");
  canvas.width = 720;
  canvas.height = 1280;
  const context = canvas.getContext("2d");
  let frame = 0;
  // A hand never holds still. The scanner can miss one exact picture forever.
  const draw = () => {
    frame += 1;
    const current = window.ekoCameraRows;
    const cell = 340 / current.length;
    const zoom = 0.98 + 0.03 * Math.sin(frame / 5);
    context.resetTransform();
    context.fillStyle = "#34383d";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.translate(360, 500);
    context.rotate(0.03 * Math.sin(frame / 7));
    context.scale(zoom, zoom);
    context.fillStyle = "#8d9196";
    context.fillRect(-300, 190, 600, 18);
    context.fillStyle = "#121213";
    context.fillRect(-270, -190, 540, 380);
    context.fillStyle = "#f3efec";
    for (const [y, row] of current.entries()) {
      for (const [x, isDark] of row.entries()) {
        if (isDark) context.fillRect(x * cell - 170, y * cell - 170, cell + 0.3, cell + 0.3);
      }
    }
  };
  draw();
  setInterval(draw, 100);
  navigator.mediaDevices.getUserMedia = async () => canvas.captureStream(10);
}
