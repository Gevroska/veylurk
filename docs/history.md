# Search your chat history

Open **Observation history** in the [local dashboard](http://127.0.0.1:8794). Searches use the data on this computer. Veylurk starts recording a channel when you add it.

| To find | Enter |
| --- | --- |
| Channels where one account appeared | **Account login** only |
| Accounts recorded in a channel | **Channel login** only |
| When an account appeared in one channel | Both logins |
| Broadcasts associated with an account | In **Broadcasts**, enter **Viewer / account login** and leave **Channel login (optional)** blank |

Use exact logins. As you type, Veylurk suggests up to eight stored logins that start with those letters, ignoring case. Matches include Community samples and history from paused or removed channels. Click a name or use the arrow keys and Enter, then submit the search. Escape closes the list. Suggestions never contact Twitch.

**From** includes the selected instant and **Until** excludes it. The search form converts local times to UTC. Choose **All sources**, **IRC** or **Community** to filter the results. Community records have their own pages and cursors.

## Read the timeline

Each point marks when Veylurk received a record. Drag horizontally to zoom, or use the zoom and reset buttons. Hover over a point or patterned interval to see the broadcast title if one was recorded. Zooming preserves the search dates. You can load more pages without changing the search.

For a channel, **Inspect chat evidence at a time** lets you check a past instant. A record at that time is direct evidence. An earlier record in an open visit supports only an inference. If neither exists, the result is **Unknown**. You can't select a future time.

The [timeline guide](timeline.md) explains the symbols, date bounds and paging. The optional [Community model](community-presence-model.md) adds estimates alongside the original points.

## Find a broadcast

[Set up broadcast metadata](twitch.md#broadcast-metadata) to start recording titles, categories and viewer counts. The channel chart shows individual reports and leaves gaps between them.

Filter **Broadcasts** by account, channel or time, then choose **View summary / visits / events**. The account chart covers the selected dates within the broadcast's reported window, from its reported start through its last confirmed live check. An inferred association can rely on an earlier observation in the same session. Its timestamp stays visible.

Count accounts, visits and records separately. If a single account leaves and returns, it can have two visits and many records. A visit can start before your search window or end after it. The summary distinguishes accounts recorded inside the window from those inferred from earlier records.

## What counts as a visit?

Veylurk keeps IRC `NAMES`, `JOIN`, `PART` and end-of-`NAMES` events with the channel, receipt time and connection session. It excludes its own generated guest nickname and retains other guest names. IRC nicknames can change, so a rename can split one person's history across logins.

A visit groups supporting records. Its first and last positive observations appear above the raw events. A `PART` closes the visit without extending the last positive observation. A later `JOIN` can start another visit. A delayed or repeated roster after a departure can be ambiguous. Those segments don't count as supported visits. Veylurk keeps the original events so it can recompute visits.

Connection history records room attempts, failures and endings separately. After an interruption, Veylurk records recovery the next time it opens the database. That time doesn't tell you exactly when the previous process stopped. Gaps between sessions remain unknown.

## Why someone might be missing

Twitch can send duplicate or out-of-order [IRC messages](https://dev.twitch.tv/docs/chat/irc/#parsing-messages). A late `JOIN` can be part of the initial roster. Twitch documents a [limit on membership events](https://dev.twitch.tv/docs/chat/irc/#part-command) in rooms with more than 1,000 chat users. The video viewer count measures a different population. An empty roster, the end of a roster or a quiet connection cannot establish absence. Guest access can also change.

Community points show accounts returned in individual samples. A missing login in a sample doesn't prove a departure. Neither source measures video viewing, anonymous viewers or watch time.

## Keep your history

Pausing or removing a channel leaves its records searchable. History has no automatic expiry. The SQLite database and write-ahead log grow over time. Follow the [offline backup procedure](windows-operation.md#offline-backup) before moving your data. Copying the database alone while Veylurk runs can miss recent records.

To change the dashboard's appearance, choose **Auto (system)**, **Light** or **Dark** under **Theme**. Auto follows changes to your browser or system preference. The browser remembers the setting for this local address. If storage is unavailable, the setting lasts only for the current tab.
