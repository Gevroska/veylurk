# Building Veylurk on Windows

Veylurk is a Rust application with an embedded web interface. Node.js is only needed for development tests. The packaged app serves its own assets without a CDN or third-party scripts.

## Build from source

From the repository root with a stable Rust toolchain, run

```powershell
cargo build --release --locked --bin veylurk
.\target\release\veylurk.exe --help
```

The [Windows workflow](https://github.com/Gevroska/veylurk/actions/workflows/windows.yml) also packages the launchers, documentation and separate tools.

## Run the checks

```text
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
node --test web/app.test.cjs web/theme.test.cjs crates/community-source/tests/community-ui.test.cjs
powershell.exe -NoProfile -File scripts/Test-VeylurkLauncher.ps1
powershell.exe -NoProfile -File scripts/Test-VeylurkOperations.ps1
powershell.exe -NoProfile -File scripts/Test-VeylurkMeasurement.ps1
cargo test --locked scale_workload -- --ignored --nocapture --test-threads=1
cargo build --release --locked --bin veylurk
```

The HTTP and WebSocket fixtures run locally without Twitch credentials. The Windows workflow checks both help commands, startup, local APIs, embedded assets and timed shutdown with an empty temporary database. The packaged tests exercise active-lock backup refusal, shutdown and offline backup and restore. Startup fixtures mock Task Scheduler. They don't install tasks.

The [10, 25 and 50 channel workloads](performance.md) exercise historical queries and restart retention. Use [local measurement](measurement.md) for a running instance. It leaves channels, the database and collection policy unchanged and reports an unavailable API or replacement process as a measurement gap. See [remaining work](remaining-work.md) for live validation and login or reboot checks.

## How collection works

One IRC connection serves the channels selected by the saved policy. Veylurk paces JOIN requests, sends keepalives, bounds its queues and backs off on reconnect. Each room attempt has its own recorded session. An unavailable room retries independently with increasing delays. Changing one channel leaves healthy sessions running.

The server listens only on `127.0.0.1` and accepts changes from its own origin. There are no remote accounts, remote access mode or CSV export.

A database lock prevents concurrent writers from separate instances. **Collection health** warns below 512 MiB of free space on the database volume. Unavailable measurements stay unknown. A storage failure requests a graceful shutdown with a failure exit so [Task Scheduler](windows-operation.md#optional-startup-at-login) can retry. Unsaved observations can't be recovered.

[Local diagnostics](diagnostics.md) record operation identifiers and numeric error codes outside SQLite. The dashboard separates the first storage failure from cleanup errors. The journal is bounded and best effort. It excludes SQL, logins and credentials.

## Earlier live checks

These short runs describe specific builds and workloads. They don't establish endurance, completeness or memory use at scale.

- Two 120-second runs on two channels saved 691 observations, reloaded all 691 and reached 2,083. Both searches, pause and resume, and clean exits worked. Peak working set was about 18.1 MB.
- Revision `43831ae` passed Windows checks and saved seven Community samples with 737 member records across two live channels in four minutes. Source filters and browser shutdown worked. A restart reused the website session and saved metadata credentials.

## Standalone IRC probe

`veylurk-irc-probe` remains available separately for a bounded aggregate-only experiment on up to three channels:

```text
veylurk-irc-probe --channel firstchannel --channel secondchannel --window 30 --timeout 60
```

The probe keeps names in memory and prints aggregate JSON per channel on success. `initial_observed_accounts` counts the set at the first NAMES terminator. `observed_accounts_at_end` counts the set derived from received events at the end. Neither is a verified population. JOIN and PART counts include possible duplicates and delayed roster delivery.

The window starts once all initial terminators arrive. `--window` accepts 0–300 seconds and `--timeout` accepts 15–600 seconds including teardown. The probe doesn't reconnect or save history.

Registration sends CAP, PASS and NICK as separate WebSocket text messages. Twitch rejected a combined registration in a controlled check. Incoming messages can contain several IRC lines. Fixtures cover framing, acknowledgement order, keepalives, identity, reordering, limits, failures and teardown.

## Historical probes

`veylurk-probe` and `veylurk-browser-probe` preserve earlier HTTP and browser experiments. Their CommunityTab route returned `IntegrityCheckFailed`. The app uses the normal signed-in embedded page. It doesn't replay private requests or obtain integrity tokens.

The Windows workflow's manual `legacy_browser` option builds the historical browser bundle. The regular build excludes its Node.js, Playwright and Chromium downloads.

Veylurk's source uses the [Unlicense](../LICENSE). Dependencies retain their own licenses.
