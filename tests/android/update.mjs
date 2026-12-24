import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

/**
 * An old copy of eko replaces itself with the latest GitHub release, without a tap.
 * Both must carry the release signature.
 *
 *   node tests/android/update.mjs path/to/old.apk
 */
const APP = "com.allpyq.eko";
const latest = await fetch("https://github.com/Noelithub77/eko/releases/latest/download/latest.json").then((response) => response.json());

adb("install", process.argv[2]);
const before = installedVersion();
if (before === latest.version) throw new Error("The old app must be older than the release");
adb("shell", "settings", "put", "global", "hide_error_dialogs", "1");
// The one switch a person flips in Android's settings.
adb("shell", "appops", "set", APP, "REQUEST_INSTALL_PACKAGES", "allow");
open();
await until("download", () => adb("logcat", "-d", "-s", "EkoUpdater").includes(`Version ${latest.version} is ready`));
if (installedVersion() !== before) throw new Error("eko replaced itself while it was on screen");
adb("shell", "input", "keyevent", "KEYCODE_HOME");
await until("install", () => installedVersion() === latest.version);
// Android still closes the old app just after the new version shows.
await delay(5_000);
open();
await until("start again", () => adb("shell", "dumpsys", "activity", "activities").match(/topResumedActivity=.*/)?.[0].includes(APP));
await delay(5_000);
if (adb("logcat", "-b", "crash", "-d").includes(APP)) throw new Error("The updated app crashed");
console.log(`Android update test passed: ${before} became ${latest.version}`);

function open() {
  adb("shell", "am", "start", "-n", `${APP}/com.codialo.eko.MainActivity`);
}

function installedVersion() {
  return adb("shell", "dumpsys", "package", APP).match(/versionName=(\S+)/)?.[1];
}

async function until(step, isDone) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (isDone()) return;
    await delay(2_000);
  }
  const log = adb("logcat", "-d").split("\n").filter((line) => line.includes(APP) || /EkoUpdate|PackageInstaller|Tauri\/Console|AndroidRuntime|isn't responding|ANR in/.test(line));
  console.error([
    log.slice(-120).join("\n"),
    `crashes: ${adb("logcat", "-b", "crash", "-d")}`,
    `in front: ${adb("shell", "dumpsys", "activity", "activities").match(/topResumedActivity=.*/)?.[0]}`,
    `process: ${adb("shell", "pidof", APP, "||", "echo", "none")}`,
  ].join("\n"));
  mkdirSync("shots", { recursive: true });
  writeFileSync("shots/failed.png", execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 64 * 1024 * 1024 }));
  throw new Error(`eko did not ${step} in two minutes`);
}

function adb(...args) {
  return execFileSync("adb", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}
