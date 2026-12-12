# Twitch setup

Start with the [Windows launcher](windows-operation.md) and add up to 50 channels. Separate logins with commas, spaces or new lines. Veylurk combines duplicates. Adding an existing channel resumes tracking. You can pause a channel without losing its history.

| What you want to record | Source | What you need |
| --- | --- | --- |
| Chat membership events | IRC | Nothing extra |
| Periodic snapshots of the Community list | Twitch Popout Chat | A Twitch sign-in in Veylurk and the existing Windows WebView2 runtime |
| Live status, titles, categories and viewer counts | Twitch API | Your own Twitch application's client ID and secret |

The two optional features work independently. Signing in to the website doesn't configure the API, and API credentials don't sign you in to the website.

## Community samples

1. In **Health**, expand **Sampling settings and Twitch sign-in** and choose **Open Twitch sign-in**. This pauses Community collection.
2. Sign in only in the Twitch window that Veylurk opens.
3. Set **Community collection** to **Enabled**, choose a cadence and click **Save Community settings**.
4. Click **Resume Community collection**. Closing the sign-in window leaves the collector paused.

Veylurk opens one embedded browser at a time and closes it after each sample. It keeps its own profile in `community-browser-profile` beside the database. You don't need an extension or a separate browser. Veylurk doesn't import browser sessions. Developers can select an existing Veylurk profile with `--community-profile`.

### How often will I get a sample?

New installations start with collection disabled and **Adaptive** selected, with a five-minute baseline. **Adaptive** uses the last saved response to shorten the target interval for larger chats. Small or unknown chats use the baseline. **Fixed** uses the same target for each channel. Installations that predate adaptive sampling keep their fixed cadence when upgraded.

The collector takes turns across channels, leaves at least 30 seconds between jobs and backs off after failures. An access denial can pause collection across restarts. Compare each channel's target and actual interval in **Health**. See [sampling cadence](community-cadence.md) for the calculation and [automatic recovery](community-autorecovery.md) for retry behavior.

### How should I read the estimates?

A sample records the accounts Twitch returned at one local receipt time. It doesn't establish that each response is fresh, complete or independent.

In an account or broadcast chart, **Model estimates — uncalibrated** uses complete sample opportunities to estimate presence or absence at specific points. It also shows uncertain and unknown results. Expand the assumptions to adjust connection duration, detection, reporting errors, lag and gaps. These changes leave the records and collection settings alone.

The 99% label requires agreement across all tested scenarios at the evaluated midpoint. It doesn't apply to an entire interval. The spread across assumptions isn't a confidence interval. See the [model guide](community-presence-model.md) for details.

## Broadcast metadata

If Veylurk is running, stop it gracefully before using the setup launcher. Use your existing confidential Twitch application or [register one with Twitch](https://dev.twitch.tv/docs/authentication/register-app/). Registration requires a verified account and two-factor authentication.

From the extracted package, run

```powershell
powershell.exe -NoProfile -STA -File .\Setup-Twitch.ps1
```

Enter your client ID and secret in the local window and choose **Start Veylurk**. The secret field is masked. Leave **Remember** unchecked to use these credentials for this launch only. Any previously saved pair stays in place. Checking **Remember** replaces the saved pair.

### Where credentials live

Veylurk encrypts remembered credentials with [Windows DPAPI](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.protecteddata.protect) for the current Windows user. To forget them, remove only `data\twitch-credentials.dpapi`. Your history stays intact.

`Start-Veylurk.ps1` first checks for both `VEYLURK_TWITCH_CLIENT_ID` and `VEYLURK_TWITCH_CLIENT_SECRET` in the inherited environment. Otherwise it uses the saved pair, if available, or starts without metadata. An incomplete pair or unreadable credential file produces an error.

The launcher sets credentials in the child process only. It doesn't write them to command arguments, console output, SQLite or your Windows environment settings. Secrets remain in process memory while needed. Keep them out of screenshots, logs and support messages.

### Live status and collection policy

**All enabled channels** is the default. **Live channels only** pauses chat collection for a channel after a fresh, successful offline report. Missing credentials, unresolved logins, failed checks and stale reports leave status **Unknown** and collection running. Veylurk saves your policy and channel choices in SQLite.

Veylurk checks enabled channels in batches about once a minute, independently of IRC, and respects [rate limits](https://dev.twitch.tv/docs/api/guide/#twitch-rate-limits). It uses the [client credentials grant](https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/#client-credentials-grant-flow), [validates tokens](https://dev.twitch.tv/docs/authentication/validate-tokens/) when issued and hourly, and requests a new app token when needed. App tokens have no refresh token.

[Get Streams](https://dev.twitch.tv/docs/api/reference/#get-streams) supplies the stream ID, reported start, title, category, language and viewer count. Veylurk retains changes and successful check times. See [broadcast search](history.md#find-a-broadcast) for how it connects those reports to chat records.
