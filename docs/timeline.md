# Account timelines and confidence

An account timeline shows received Twitch chat evidence on a shared time axis. It does not measure video viewing or establish continuous attendance.

## Use the chart

In **History**, search for a **Viewer login** to compare channels. Add a **Channel login** to check a particular pair. Open **Filters** to set local search dates.

The timeline starts with the latest seven days when both dates are blank. Use **Range** to choose 7, 14, 28, 30, 56 or 90 days, enter **Custom dates** in UTC, or choose **All retained history**. Presets end at the search's Until date, or now if blank. All retained history starts at the earliest stored collection evidence in the database, or in the selected channel if one is set. The other results keep their own search dates.

Choose **Find broadcasts** to see associated streams. The chart for an individual broadcast stays within the requested dates and the reported start through the last confirmed live check. An offline check doesn't extend that window.

Each page contains at most 25 timeline records in the interface. The API accepts up to 100. Use the page controls to inspect more evidence. The full search period stays fixed while changing pages, but collection can update derived visits between requests; pages are not an immutable snapshot. A partial page is labelled as partial: evidence outside the displayed page must not be interpreted as missing from the database.

Drag horizontally across a period or press **+** to zoom in. Press **−** to zoom out. Once you reach the edges of the loaded chart, another press loads an earlier start while keeping the end fixed. For example, the default seven days expand to 14 and then 28 days. A failed request keeps the previous chart available.

**Reset** fits the current page's loaded time range. **Load visible range** fetches records for just the zoomed period. Paging keeps the same dates. A new search or broadcast resets the view. Clipping never adds markers at an edge.

Open **Community model estimates** below the plot to calculate estimates. The initial search skips this calculation. Expand the IRC or Community evidence sections to build their detailed tables.

Hover over a positive receipt point or a patterned interval, or focus a supported shape with the keyboard, to inspect the recorded broadcast title for that channel and time. A point uses its exact receipt timestamp; a patterned interval uses the selected horizontal position. The details distinguish the selected time, the metadata check time and the first recorded time of that title. Between metadata checks, **Last reported title** is a historical snapshot, not a verified title change time.

The lookup never fills older periods with a broadcast's current title. Missing title history, unknown/offline reports, conflicting transitions, times outside the confirmed broadcast window and metadata gaps produce an unavailable explanation. Nonexact lookups across checks more than 150 seconds apart are conservatively unavailable; this is a display policy, not a confidence calculation. Stored historical titles remain available without current Twitch credentials. Hovering reads local history and makes no Twitch request.

## Read the evidence

- **Positive receipt points:** actual first and last NAMES/JOIN receipt bounds for a displayed evidence visit. These are not every intervening event. Original receipt times outside the selected window are not moved onto its edges.
- **Patterned inferred intervals:** an earlier supported positive receipt with no recorded departure or collection boundary before the indicated time, within the same session. Continuity remains uncertain. Clipping an interval does not create a new receipt.
- **Departure markers:** received PART events. A PART terminates inference; it does not establish the exact time the person left or prove absence afterward. Standalone PART receipts can appear without an earlier positive visit.
- **Unknown background:** presence and absence are not established by the displayed evidence. Missing receipts, interruptions and unloaded pages cannot prove absence.

Ambiguous roster entries after a departure and out-of-order evidence do not produce inferred intervals. Collection gaps and session boundaries prevent inferred continuity across them. Older gaps that were never recorded cannot be reconstructed. Reported boundary and receipt times remain available in the accessible details table.

## Evidence and model-based 99% estimates

The optional Community model adds conditional pointwise probability estimates
to account and broadcast charts. It uses a dynamic arrival/departure model,
actual elapsed sample times and a finite sensitivity analysis. Its separate
lanes distinguish estimated present, estimated absent, uncertain and unknown.
All model output remains explicitly uncalibrated. Cell shading refers to the
reported evaluation midpoint, not every instant in a strip or an entire visit.
Parameters, resolution, support and exclusion reasons are visible. Read
[the model contract](community-presence-model.md) before interpreting a score.

A mathematical confidence calculation requires a justified observation model. For independent, uniform samples of size `k` from a fixed population `N`, the chance of missing a continuously present account in `m` samples is:

```text
P(no detection | continuously present) = (1 - k/N)^m
```

With 100 accounts sampled from 2,000, 90 independent samples reduce that conditional miss probability to about 0.99%. That counts hypothetical independent opportunities, not the application's actual sampling cadence. This is a detection calculation under explicit assumptions. It is not `P(absent | no detection)` and does not identify an arrival or departure time.

Estimating the latter would additionally require assumptions about departures, returns, detection errors and observation dependence, followed by validation against known presence. A numerical model can produce a probability without that validation, but the result would not justify a calibrated 99% claim.

Veylurk's IRC event stream is not an independent uniform sampler. Twitch documents missing membership events in large chat rooms, and chat-connected accounts are a different population from video viewers. IRC evidence retains its existing uncertain interpretation. The separate Community model supplies experimental probabilities under declared assumptions; it does not make either source empirically calibrated or turn an estimated absence into a verified absence duration.

Sources: [NIST binomial distribution](https://www.itl.nist.gov/div898/handbook/eda/section3/eda366i.htm), [Twitch IRC membership limits](https://dev.twitch.tv/docs/chat/irc/#part-command), and [Get Chatters](https://dev.twitch.tv/docs/api/reference/#get-chatters).

## Preservation and resource bounds

The endpoints are read-only and use existing observations, visits, Community samples and collection boundaries. They neither change collection cadence nor rewrite history. Response size, page size, date range, model admission and query execution are bounded. The chart uses embedded SVG and existing theme styles without a chart library. Optional Community collection uses the existing approved WebView2 runtime.

The Windows workflow runs ordinary tests and the fixed-time 50-room buffered storage recovery fixture in separate test processes. The recovery fixture retains its debug profile, workload, four Tokio workers, PONG checks, durability assertions and original deadlines. Isolation removes overlapping storage workers from other tests; it does not establish why an earlier recovery deadline was missed or constitute extended live-capacity evidence.
