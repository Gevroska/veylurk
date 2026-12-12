# Veylurk

Search Twitch chat history by account, channel or broadcast. Veylurk runs on Windows and keeps a local SQLite database of accounts seen in chat, including those that never post. It doesn't save message text.

**Chat presence doesn't prove someone watched the stream.**

## Quick start

1. Download `veylurk-windows-x64` from **Artifacts** in a successful [Windows build](https://github.com/Gevroska/veylurk/actions/workflows/windows.yml?query=branch%3Amain).
2. Extract the ZIP and run this in PowerShell from the extracted folder.

   ```powershell
   powershell.exe -NoProfile -File .\Start-Veylurk.ps1
   ```

3. Open [the dashboard](http://127.0.0.1:8794), enter channel logins and click **Add channels**. No sign-in required.

Keep PowerShell open to collect in the background. Press **Ctrl+C** to stop.

## Try it

In **History**, enter a viewer login to see their timeline across channels. Drag to zoom in or press **−** to load earlier days. Enter just a channel name to see which accounts appeared there.

## Guides

- [Search history and read the timeline](docs/history.md)
- [Enable Community samples and broadcast titles](docs/twitch.md)
- [Run at startup or back up your history](docs/windows-operation.md)
- [Build from source](docs/development.md)

Released under the [Unlicense](LICENSE).
