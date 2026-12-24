# Rust checks in the cloud

Run Rust checks, tests and debug builds on a Daytona Linux machine instead of this computer:

```sh
pnpm ops rust check
pnpm ops rust test --lib
pnpm ops rust clippy
pnpm ops rust build
pnpm ops rust status
```

Sign in once with `daytona-v0 login --api-key KEY`. The key needs only the Sandboxes and Snapshots permissions.

## How a run works

1. Start a machine from the saved copy, which holds Rust, the system libraries and compiled dependencies.
2. Send `rust/` from the working copy, including uncommitted edits. Files ignored by Git stay local.
3. Run cargo, then delete the machine. A machine left behind by a crash is limited to 60 minutes.

The saved copy is rebuilt when `Cargo.lock`, the local Rust version or the setup steps change.

`build` downloads a debug app to `rust/target/cloud/eko`. It loads its screens from `pnpm dev:web:desktop`.

A run from the saved copy takes 10 to 25 seconds in total. Saving a new copy takes about 6 minutes. If the connection drops, the command reconnects and cargo continues.

## Limits

- Linux only. Use [platform builds](platform-builds.md) for Windows, macOS and Android.
- Daytona's free tier has 4 CPUs, 8 GB memory and 10 GB disk per machine, and 10 GB memory in total, so only one run fits at a time.
- The free $200 credit does not renew.

## Decision

**[chosen]** Daytona: free credit without a card, private, and starts in seconds. run.cloud needs a card for Linux machines. GitHub Actions is free for this repository but needs code pushed to a public branch first. GitHub Codespaces is the fallback when the credit runs out.
