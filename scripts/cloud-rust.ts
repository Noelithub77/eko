import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { z } from "zod";

export const cloudRustHelp = `pnpm ops rust <cargo command> [cargo options] [--json]

  rust check               Type-check the desktop app on a Daytona Linux machine.
  rust test --lib          Run the Rust tests there.
  rust clippy              Lint there.
  rust build               Build the debug app there and download it to
                           rust/target/cloud/eko. Start pnpm dev:web:desktop first,
                           because a debug app loads its screens from that server.
  rust status              List saved machines and any still running.

Sends the working copy of rust/, including uncommitted edits. Files ignored by Git
never leave this computer. Each run starts from a saved machine that already holds
Rust, the system libraries and compiled dependencies, and is deleted afterwards.
The first run, and the first after Cargo.lock changes, saves a new machine.

Uses the key from daytona-v0 login, or DAYTONA_API_KEY.
Linux only: use pnpm ops platforms for Windows, macOS and Android builds.`;

const project = "eko-rust";
const endpoint = "https://app.daytona.io/api";
// The largest machine on Daytona's free tier: 4 CPUs, 8 GB memory, 10 GB disk.
const baseSnapshot = "daytona-large";
const lifetimeMinutes = 60;
const packages = [
  "build-essential", "ca-certificates", "clang", "cmake", "curl", "file", "git", "libclang-dev", "pkg-config", "rsync",
  "libwebkit2gtk-4.1-dev", "libayatana-appindicator3-dev", "librsvg2-dev", "libpipewire-0.3-dev", "libasound2-dev", "libpulse-dev", "libssl-dev",
];
const root = join(import.meta.dirname, "..");

const configSchema = z.object({
  activeProfile: z.string(),
  profiles: z.array(z.object({ id: z.string(), api: z.object({ key: z.string().nullish() }) })),
});
const machineSchema = z.object({ id: z.string(), state: z.string().optional(), errorReason: z.string().nullish() });
const snapshotSchema = z.object({ id: z.string(), name: z.string(), state: z.string(), createdAt: z.string(), errorReason: z.string().nullish() });

async function apiKey(): Promise<string> {
  if (process.env.DAYTONA_API_KEY) return process.env.DAYTONA_API_KEY;
  const path = join(homedir(), ".config", "daytona", "config.json");
  if (existsSync(path)) {
    const config = configSchema.parse(JSON.parse(await readFile(path, "utf8")));
    const key = config.profiles.find((profile) => profile.id === config.activeProfile)?.api.key;
    if (key) return key;
  }
  throw new Error("Sign in with daytona-v0 login --api-key KEY, or set DAYTONA_API_KEY.");
}

type Request = (method: "GET" | "POST" | "DELETE", path: string, body?: object) => Promise<unknown>;

// These mean the request never left, so repeating it cannot start a second machine.
const unsentCodes = ["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"];

function canRepeat(method: string, error: unknown): boolean {
  if (method !== "POST") return true;
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof Error && "code" in cause && unsentCodes.includes(String(cause.code));
}

function client(key: string): Request {
  const send = async (method: string, path: string, body?: object, attempt = 1): Promise<{ response: Response; text: string }> => {
    try {
      const response = await fetch(`${endpoint}${path}`, {
        method,
        headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      return { response, text: await response.text() };
    } catch (error) {
      if (attempt === 10 || !canRepeat(method, error)) throw new Error(`Could not reach Daytona for ${method} ${path.split("?")[0]}.`, { cause: error });
      await delay(3000);
      return send(method, path, body, attempt + 1);
    }
  };
  return async (method, path, body) => {
    const { response, text } = await send(method, path, body);
    // A repeated delete can find the machine already gone.
    if (method === "DELETE" && response.status === 404) return null;
    if (!response.ok) throw new Error(`Daytona ${method} ${path.split("?")[0]} failed (${response.status}): ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };
}

async function waitFor<T extends { state?: string; errorReason?: string | null }>(load: () => Promise<T>, state: string, signal: AbortSignal): Promise<T> {
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    const current = await load();
    if (current.state === state) return current;
    if (current.state?.includes("error") || current.state?.includes("failed")) throw new Error(`Daytona reported ${current.state}: ${current.errorReason ?? "no reason given"}`);
    await delay(1000, undefined, { signal });
  }
  throw new Error(`Daytona did not reach ${state} in 15 minutes.`);
}

// Progress goes to stderr, because stdout carries the operator's JSON result.
function connect(config: string, script: string, signal: AbortSignal, input?: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", ["-F", config, "machine", script], { stdio: [input ? "pipe" : "ignore", 2, 2], signal });
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
    // A lost connection closes this pipe; the exit code already reports it.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

// ssh exits with 255 only when the connection fails. Every script here is safe to repeat,
// and cargo continues from the crates it already finished.
async function shell(config: string, script: string, signal: AbortSignal, input?: Buffer): Promise<number> {
  for (let attempt = 1; attempt <= 10; attempt++) {
    const code = await connect(config, script, signal, input);
    if (code !== 255) return code;
    console.error("Connection to the machine lost. Reconnecting.");
    await delay(3000, undefined, { signal });
  }
  throw new Error("Lost the connection to the machine 10 times.");
}

function digest(...parts: (string | Buffer)[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex").slice(0, 10);
}

function setupScript(): string {
  const version = /^rustc (\S+)/.exec(spawnSync("rustc", ["-V"], { encoding: "utf8" }).stdout ?? "")?.[1] ?? "stable";
  return [
    "set -eu",
    "sudo -n apt-get -o DPkg::Lock::Timeout=300 -o Acquire::Retries=5 update -qq --error-on=any",
    `sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 -o Acquire::Retries=5 install -y -qq --no-install-recommends ${packages.join(" ")} >/dev/null`,
    `curl -fsSL https://sh.rustup.rs | sh -s -- -y -q --profile minimal --component clippy --default-toolchain ${version}`,
    // The app embeds these folders; the Rust checks only need them to exist.
    "mkdir -p ~/work/dist/desktop ~/work/dist/web/client ~/work/rust",
  ].join("\n");
}

function packSource(): Buffer {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "rust"], { cwd: root, encoding: "utf8" });
  if (listed.status !== 0) throw new Error("Could not list the Rust files with Git.");
  const files = listed.stdout.split("\0").filter((file) => file && existsSync(join(root, file)));
  const packed = spawnSync("tar", ["-cz", "--null", "-T", "-"], { cwd: root, input: files.join("\0"), maxBuffer: 256 * 1024 * 1024 });
  if (packed.status !== 0) throw new Error(`Could not pack the Rust files: ${packed.stderr.toString("utf8").trim()}`);
  return packed.stdout;
}

// Comparing contents keeps unchanged files' dates, so cargo rebuilds exactly what changed.
const unpack = [
  "set -eu", "rm -rf /tmp/source", "mkdir /tmp/source", "tar -xz -C /tmp/source",
  "rsync -rlpc --delete --exclude=/target --exclude=/gen/schemas /tmp/source/rust/ ~/work/rust/",
].join("\n");

function cargo(args: string[]): string {
  const quoted = args.map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`).join(" ");
  // Leaving out debugging data keeps the build well inside the 10 GB disk.
  return `. ~/.cargo/env && cd ~/work/rust && CARGO_PROFILE_DEV_DEBUG=0 CARGO_BUILD_JOBS=4 cargo ${quoted}`;
}

async function download(config: string): Promise<string> {
  const fetchApp = () => spawnSync("ssh", ["-F", config, "machine", "gzip -1 -c ~/work/rust/target/debug/eko"], { stdio: ["ignore", "pipe", 2], maxBuffer: 1024 * 1024 * 1024 });
  let packed = fetchApp();
  for (let attempt = 1; packed.status === 255 && attempt < 5; attempt++) {
    await delay(3000);
    packed = fetchApp();
  }
  if (packed.status !== 0) throw new Error("Could not download the built app.");
  const target = join(root, "rust", "target", "cloud", "eko");
  await mkdir(dirname(target), { recursive: true });
  // Replacing by rename also works while the previous build is still open.
  await writeFile(`${target}.new`, gunzipSync(packed.stdout));
  await chmod(`${target}.new`, 0o755);
  await rename(`${target}.new`, target);
  return target;
}

export async function cloudRustOperator(args: string[]): Promise<Record<string, unknown>> {
  const command = args.filter((arg, index) => arg !== "--json" || args.slice(0, index).includes("--"));
  const [action = "--help"] = command;
  const environment = "daytona";
  if (action === "--help" || action === "help") return { environment, help: cloudRustHelp };
  if (!["check", "test", "clippy", "build", "status"].includes(action)) throw new Error(`Use check, test, clippy, build or status.\n\n${cloudRustHelp}`);
  if (action === "build" && command.includes("--release")) throw new Error("Use pnpm ops local:deploy or pnpm ops platforms for release builds; they include the screens.");

  const request = client(await apiKey());
  const machinesWith = async (labels: Record<string, string>) =>
    z.object({ items: z.array(machineSchema) }).parse(await request("GET", `/sandbox?labels=${encodeURIComponent(JSON.stringify(labels))}`)).items;
  const saved = async () => z.object({ items: z.array(snapshotSchema) }).parse(await request("GET", "/snapshots?limit=100")).items
    .filter((item) => item.name.startsWith(`${project}-`))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (action === "status") {
    return { environment, saved: await saved(), machines: await machinesWith({ project }) };
  }

  const started = Date.now();
  const seconds = () => Math.round((Date.now() - started) / 1000);
  const setup = setupScript();
  const recipe = `${project}-${digest(baseSnapshot, setup)}`;
  const name = `${recipe}-${digest(await readFile(join(root, "rust", "Cargo.lock")))}`;
  const existing = await saved();
  const usable = existing.filter((item) => item.name.startsWith(recipe) && ["active", "inactive"].includes(item.state));
  const exact = usable.find((item) => item.name === name);
  const source = exact ?? usable[0];

  const scratch = await mkdtemp(join(tmpdir(), "eko-rust-"));
  const config = join(scratch, "ssh");
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.once("SIGINT", cancel).once("SIGTERM", cancel);
  const machines: string[] = [];
  const start = async (snapshot: string) => {
    const labels = { project, run: randomUUID() };
    const { id } = await request("POST", "/sandbox", { snapshot, labels, autoStopInterval: 0, ttlMinutes: lifetimeMinutes })
      .then((machine) => machineSchema.parse(machine))
      .catch(async (error: unknown) => {
        // The reply can be lost or slow after Daytona has already started the machine.
        const [machine] = await machinesWith(labels);
        if (!machine) throw error;
        return machine;
      });
    machines.push(id);
    await waitFor(async () => machineSchema.parse(await request("GET", `/sandbox/${id}`)), "started", stop.signal);
    const { token } = z.object({ token: z.string() }).parse(await request("POST", `/sandbox/${id}/ssh-access?expiresInMinutes=${lifetimeMinutes}`));
    await writeFile(config, `Host machine\n  HostName ssh.app.daytona.io\n  User ${token}\n  StrictHostKeyChecking accept-new\n  ConnectTimeout 15\n  ServerAliveInterval 10\n  LogLevel ERROR\n`, { mode: 0o600 });
    return id;
  };
  try {
    if (source?.state === "inactive") {
      await request("POST", `/snapshots/${source.id}/activate`);
      await waitFor(async () => snapshotSchema.parse(await request("GET", `/snapshots/${source.id}`)), "active", stop.signal);
    }
    const id = await start(source?.name ?? baseSnapshot);
    if (!source && await shell(config, setup, stop.signal)) throw new Error("Could not prepare the machine.");
    if (await shell(config, unpack, stop.signal, packSource())) throw new Error("Could not send the Rust files.");
    const readyAfterSeconds = seconds();
    if (!exact) {
      const warm = [["check"], ["clippy"], ["test", "--lib", "--no-run"], ["build"]].map(cargo).join(" && ");
      if (await shell(config, warm, stop.signal)) throw new Error("The Rust code did not build, so no machine was saved. Fix the errors above and run again.");
    }
    const passed = await shell(config, cargo(command), stop.signal) === 0;
    const app = passed && action === "build" ? await download(config) : undefined;
    const cargoSeconds = seconds() - readyAfterSeconds;
    if (!exact) {
      // Only a stopped machine can be saved.
      await request("POST", `/sandbox/${id}/stop`);
      await waitFor(async () => machineSchema.parse(await request("GET", `/sandbox/${id}`)), "stopped", stop.signal);
      await request("POST", `/sandbox/${id}/snapshot`, { name });
      await waitFor(async () => (await saved()).find((item) => item.name === name) ?? { state: "pending" }, "active", stop.signal);
      for (const old of existing) await request("DELETE", `/snapshots/${old.id}`);
    }
    return { environment, success: passed, cargo: command.join(" "), savedNewMachine: !exact, readyAfterSeconds, cargoSeconds, seconds: seconds(), ...(app ? { app } : {}) };
  } finally {
    process.off("SIGINT", cancel).off("SIGTERM", cancel);
    await rm(scratch, { recursive: true, force: true });
    for (const id of machines) {
      await request("DELETE", `/sandbox/${id}`).catch((error: unknown) => console.error(`Machine ${id} was not deleted and stops itself within ${lifetimeMinutes} minutes.`, error));
    }
  }
}
