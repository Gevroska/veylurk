(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const clock = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "medium" });
  const timelineClock = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "long" });
  const timelineDay = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });
  const timelineYearDay = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" });
  const timelineTime = new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  const millisecondsPerDay = 86_400_000;
  const modelRangeLimit = 31 * millisecondsPerDay;
  const numbers = new Intl.NumberFormat();
  const pendingChannels = new Set();
  const expandedChannels = new Set();
  const loginSuggestions = [];
  let channels = [];
  let metadata = null;
  let refreshInProgress = false;
  let channelsGeneration = 0;
  let channelsLoaded = false;
  let healthLoaded = false;
  let healthDiagnostics = null;
  let renderedChannelsSignature = null;
  let searchQuery = null;
  let broadcastQuery = null;
  let settings = null;
  let settingsDirty = false;
  let settingsSaving = false;
  let settingsGeneration = 0;
  let stopping = false;
  let stopped = false;
  let collectorStatus = null;
  let activeTimelineCancel = null;
  let communityStatus = null;
  let lastCommunityPaused = false;
  let communitySettings = null;
  let communityDirty = false;
  let communitySaving = false;
  let communityGeneration = 0;
  let communityRefreshRequested = false;

  function node(tag, text, className) {
    const result = document.createElement(tag);
    if (text !== undefined && text !== null) result.textContent = String(text);
    if (className) result.className = className;
    return result;
  }

  function message(id, text, tone = "") {
    const target = $(id);
    target.textContent = text;
    target.className = "inline-message" + (tone ? " " + tone : "");
  }

  function failure(error) {
    return error instanceof Error ? error.message : "The local app could not complete this request.";
  }

  function timestamp(value) {
    if (!value) return node("span", "Not recorded", "quiet");
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return node("span", "Unknown time", "quiet");
    const result = node("time", clock.format(date));
    result.dateTime = date.toISOString();
    result.title = date.toISOString();
    return result;
  }

  function count(value) {
    return Number.isFinite(value) && value >= 0 ? numbers.format(value) : "Unknown";
  }

  function bytes(value) {
    if (!Number.isFinite(value) || value < 0) return "Unknown";
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    let size = value;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
    return `${numbers.format(Math.round(size * 10) / 10)} ${units[index]}`;
  }

  function label(value) {
    const text = typeof value === "string" ? value.replaceAll("_", " ") : "unknown";
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  function badge(text, tone = "neutral") { return node("span", text, "badge " + tone); }

  function button(text, handler, className = "secondary small") {
    const result = node("button", text, className);
    result.type = "button";
    result.addEventListener("click", handler);
    return result;
  }

  function login(raw, optional = false) {
    const result = raw.trim().replace(/^[#@]/, "").toLowerCase();
    if (optional && !result) return "";
    if (!/^[a-z0-9_]{1,25}$/.test(result)) {
      throw new Error("Use an exact login with 1–25 letters, digits, or underscores. Display names and URLs are not accepted.");
    }
    return result;
  }

  function dateInput(id, { required = false, utc = false } = {}) {
    const raw = $(id).value.trim();
    if (!raw && !required) return "";
    const invalid = utc ? "Enter a valid UTC date and time." : "Enter a valid local date and time.";
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(raw)) throw new Error(invalid);
    const date = new Date(utc ? raw + "Z" : raw);
    if (!Number.isFinite(date.getTime())) throw new Error(invalid);
    const [wholeSeconds, fraction = ""] = raw.split(".");
    const expected = (wholeSeconds.length === 16 ? wholeSeconds + ":00" : wholeSeconds) + "." + fraction.padEnd(3, "0") + "Z";
    const clockTime = utc ? date : new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
    if (clockTime.toISOString() !== expected) throw new Error(utc ? invalid : "This local date and time does not exist. Check the date or daylight-saving transition.");
    return date.toISOString();
  }

  function timeRange(prefix) {
    const from = dateInput(prefix + "-from");
    const to = dateInput(prefix + "-to");
    if (from && to && Date.parse(to) <= Date.parse(from)) throw new Error("The end time must be later than the start time.");
    return { from, to };
  }

  function url(path, parameters = {}) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(parameters)) {
      if (value !== null && value !== undefined && value !== "") query.set(key, String(value));
    }
    return path + (query.size ? "?" + query.toString() : "");
  }

  async function api(path, options = {}) {
    const target = new URL(path, location.origin);
    if (target.origin !== location.origin || !target.pathname.startsWith("/api/") ||
        location.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) {
      throw new Error("Open this interface from the Veylurk local address.");
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener("abort", cancel, { once: true });
    }
    const requestTimeout = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.min(options.timeoutMs, 15000) : 15000;
    const deadline = setTimeout(() => controller.abort(), requestTimeout);
    try {
      const response = await fetch(target.href, {
        method: options.method || "GET",
        headers: { Accept: "application/json", ...(options.method && options.method !== "GET" ? { "Content-Type": "application/json" } : {}) },
        body: options.body ? JSON.stringify(options.body) : undefined,
        mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store",
        referrerPolicy: "same-origin", signal: controller.signal,
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = data && data.error && typeof data.error.message === "string" ? data.error.message.slice(0, 1000) : `Request failed (${response.status}).`;
        throw new Error(detail);
      }
      if (!data || typeof data !== "object") throw new Error("The local app returned an unreadable response.");
      return data;
    } catch (error) {
      if (error && error.name === "AbortError") throw new Error("The local app took too long to respond. Try again.");
      if (error instanceof TypeError) throw new Error("Cannot reach the local app. Check that Veylurk is still running, then retry.");
      throw error;
    } finally {
      clearTimeout(deadline);
      if (options.signal) options.signal.removeEventListener("abort", cancel);
    }
  }

  function attachLoginSuggestions(id, kind, section, onSelect) {
    const input = $(id);
    const popup = $(id + "-suggestions");
    const list = $(id + "-listbox");
    const status = $(id + "-suggestion-status");
    let timer = null;
    let controller = null;
    let generation = 0;
    let dismissed = true;
    let requestedPrefix = "";
    let suggestions = [];
    let highlighted = -1;
    const prefix = () => input.value.trim().toLowerCase();
    const current = (request, query) => request === generation && !dismissed &&
      document.activeElement === input && !document.hidden && !$("section-" + section).hidden &&
      !input.disabled && prefix() === query;

    function dismiss() {
      generation += 1;
      dismissed = true;
      requestedPrefix = "";
      clearTimeout(timer); timer = null;
      if (controller) controller.abort();
      controller = null;
      suggestions = [];
      highlighted = -1;
      popup.hidden = true;
      list.replaceChildren();
      status.textContent = "";
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    }

    function select(index) {
      if (!current(generation, requestedPrefix) || popup.hidden || !suggestions[index]) return;
      input.value = suggestions[index];
      dismiss();
      onSelect();
    }

    function render(text, values = []) {
      suggestions = values;
      highlighted = -1;
      input.removeAttribute("aria-activedescendant");
      list.replaceChildren(...values.map((value, index) => {
        const option = node("li", value, "login-suggestion");
        option.id = id + "-suggestion-" + index;
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", "false");
        // Keep input focus for keyboard and assistive-technology navigation.
        option.addEventListener("pointerdown", (event) => event.preventDefault());
        option.addEventListener("click", () => select(index));
        return option;
      }));
      status.textContent = text;
      popup.hidden = false;
      input.setAttribute("aria-expanded", "true");
    }

    function schedule() {
      dismiss();
      const query = prefix();
      if (!/^[a-z0-9_]{1,25}$/.test(query) || document.activeElement !== input ||
          document.hidden || $("section-" + section).hidden || input.disabled) return;
      dismissed = false;
      requestedPrefix = query;
      const request = generation;
      timer = setTimeout(async () => {
        timer = null;
        if (!current(request, query)) return;
        const pending = new AbortController();
        controller = pending;
        render("Looking for stored " + (kind === "account" ? "accounts" : "channels") + "…");
        try {
          const data = await api(url("/api/suggestions", { kind, prefix: query, limit: 8 }), { signal: pending.signal });
          if (!current(request, query)) return;
          const values = rows(data, "suggestions");
          if (data.kind !== kind || values.length > 8 || values.some((value, index) =>
            typeof value !== "string" || !/^[a-z0-9_]{1,25}$/.test(value) ||
            !value.startsWith(query) || (index > 0 && values[index - 1] >= value))) {
            throw new Error("Unexpected login suggestions.");
          }
          render(values.length ? `${values.length} stored ${kind}${values.length === 1 ? "" : "s"}. Use the arrow keys to choose.` : `No stored ${kind}s match. You can still enter an exact login.`, values);
        } catch (_) {
          if (current(request, query)) render("Suggestions unavailable. You can still enter an exact login.");
        } finally { if (controller === pending) controller = null; }
      }, 180);
    }

    input.addEventListener("input", schedule);
    input.addEventListener("focus", schedule);
    input.addEventListener("blur", dismiss);
    input.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        if (!dismissed) event.preventDefault();
        dismiss();
      } else if (event.key === "Tab") dismiss();
      else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !popup.hidden && suggestions.length) {
        event.preventDefault();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        highlighted = highlighted < 0 ? (direction > 0 ? 0 : suggestions.length - 1) :
          (highlighted + direction + suggestions.length) % suggestions.length;
        for (let index = 0; index < list.children.length; index += 1) list.children[index].setAttribute("aria-selected", String(index === highlighted));
        const option = list.children[highlighted];
        input.setAttribute("aria-activedescendant", option.id);
        option.scrollIntoView({ block: "nearest" });
      } else if (event.key === "Enter" && highlighted >= 0 && !popup.hidden) {
        event.preventDefault();
        select(highlighted);
      }
    });
    loginSuggestions.push({ section, dismiss });
  }

  function dismissLoginSuggestions(section) {
    for (const suggestions of loginSuggestions) if (!section || suggestions.section === section) suggestions.dismiss();
  }

  function rows(data, key) {
    if (!Array.isArray(data[key])) throw new Error("The local app returned an unexpected result format.");
    return data[key];
  }

  function table(headers, data, makeRow, caption) {
    const wrapper = node("div", null, "table-wrap");
    wrapper.tabIndex = 0;
    wrapper.setAttribute("role", "region");
    wrapper.setAttribute("aria-label", caption || "Scrollable results table");
    const result = node("table");
    if (caption) result.append(node("caption", caption));
    const head = node("thead");
    const headings = node("tr");
    for (const heading of headers) {
      const cell = node("th", heading);
      cell.scope = "col";
      headings.append(cell);
    }
    head.append(headings);
    const body = node("tbody");
    for (const item of data) body.append(makeRow(item));
    result.append(head, body);
    wrapper.append(result);
    return wrapper;
  }

  function cell(content, className) {
    const result = node("td", null, className);
    if (content instanceof Node) result.append(content);
    else if (content !== undefined && content !== null) result.textContent = String(content);
    return result;
  }

  function empty(text) { return node("p", text, "empty"); }

  function navigate(section) {
    if (location.hash !== "#" + section) location.hash = section;
    showSection();
  }

  function showSection() {
    if (activeTimelineCancel) activeTimelineCancel();
    const requested = location.hash.slice(1);
    const section = ["channels", "history", "broadcasts", "health"].includes(requested) ? requested : "history";
    if ($("section-" + section).hidden) window.scrollTo?.(0, 0);
    for (const suggestions of loginSuggestions) if (suggestions.section !== section) suggestions.dismiss();
    for (const name of ["channels", "history", "broadcasts", "health"]) $("section-" + name).hidden = name !== section;
    for (const link of document.querySelectorAll("[data-section]")) {
      if (link.dataset.section === section) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
  }

  function openHistory(account, channel) {
    $("search-account").value = account || "";
    $("search-channel").value = channel || "";
    navigate("history");
    startSearch();
    $("history-title").focus({ preventScroll: true });
    $("section-history").scrollIntoView({ block: "start" });
  }

  function historyLink(text, account, channel) {
    return button(text, () => openHistory(account, channel), "link-button");
  }

  function renderChannels() {
    const rooms = collectorStatus && Array.isArray(collectorStatus.rooms) ? collectorStatus.rooms : [];
    const receiptFor = (channel) => { const room = rooms.find((item) => item.channel === channel.login); return room ? room.last_positive_at : channel.last_observed_at; };
    const signature = JSON.stringify([channels, rooms, channels.map((channel) => receiptFor(channel) && Date.now() - Date.parse(receiptFor(channel)) >= 300000), metadata && metadata.channels, [...pendingChannels].sort(), settings, stopping]);
    if (signature === renderedChannelsSignature) return;
    renderedChannelsSignature = signature;
    const container = $("channels-results");
    const focused = document.activeElement;
    const focusKey = focused && container.contains(focused) ? focused.dataset.channelAction : null;
    const oldList = container.querySelector(".table-wrap");
    const scrollLeft = oldList?.scrollLeft || 0;
    const scrollTop = oldList?.scrollTop || 0;
    $("start-tracking").hidden = channels.length !== 0;
    if (!channels.length) $("add-panel").open = true;
    const tracked = channels.filter((channel) => channel.tracked !== false);
    $("channel-count").textContent = `${count(tracked.length)} tracked · ${count(channels.length - tracked.length)} history only`;
    if (!channels.length) {
      $("channels-results").replaceChildren(empty("No channels yet. Add channel logins above to start collecting chat evidence."));
      return;
    }
    const ordered = [...channels].sort((a, b) => Number(b.tracked !== false) - Number(a.tracked !== false) || String(a.login).localeCompare(String(b.login)));
    const content = table(["Channel", "Broadcast", "Tracking / evidence quality", "Latest receipt", "Actions"], ordered, (channel) => {
      const row = node("tr");
      const historical = channel.tracked === false;
      const room = rooms.find((item) => item.channel === channel.login);
      const collectionState = room ? room.state : channel.collection_state;
      const collection = new Map([
        ["joining", ["Joining chat", "warning"]],
        ["collecting", ["Collecting chat", "good"]],
        ["unavailable", ["Membership unavailable", "bad"]],
        ["policy_paused", ["Paused while offline", "neutral"]],
        ["gap", ["Coverage gap", "warning"]],
        ["stopped", ["Stopped", "neutral"]],
      ]).get(collectionState);
      const state = node("div");
      state.append(historical ? badge("History only") : !channel.enabled ? badge("Paused", "warning") : collection ? badge(...collection) : channel.active_session_id != null ? badge("Session open", "good") : badge("Waiting for session", "warning"));
      if (!historical && channel.enabled && (room && room.last_error || channel.collection_error)) state.append(node("span", room && room.last_error || channel.collection_error, "secondary-line"));
      const report = metadata && Array.isArray(metadata.channels) ? metadata.channels.find((entry) => entry.channel === channel.login) : null;
      const live = report && !report.stale && ["live", "offline"].includes(report.state) ? report.state : "unknown";
      const policyPaused = !historical && channel.enabled && settings && settings.collection_mode === "live_only" && live === "offline";
      if (policyPaused) state.replaceChildren(badge("Paused while offline"));
      const liveState = node("div");
      liveState.append(badge(label(live), live === "live" ? "good" : "neutral"));
      if (report && report.checked_at) liveState.append(node("span", `${report.stale ? "Stale report" : "Checked"}: ${timestamp(report.checked_at).textContent}`, "secondary-line"));
      if (live === "unknown" && settings && settings.collection_mode === "live_only" && channel.enabled) liveState.append(node("span", "Unknown: chat observation continues", "secondary-line"));
      const evidenceReceipt = receiptFor(channel);
      const receiptAge = evidenceReceipt ? Date.now() - Date.parse(evidenceReceipt) : NaN;
      const quality = policyPaused ? "Current offline metadata pauses chat observation; metadata checks continue." : historical || !channel.enabled ? "Collection inactive; retained evidence only." : collectionState === "unavailable" ? "Membership evidence unavailable; completeness unknown." : collectionState === "gap" ? "Recorded collection gap; continuity is unknown." : !Number.isFinite(receiptAge) ? "No recent positive receipts; coverage unknown. Silence is inconclusive." : receiptAge >= 300000 ? "No recent positive receipts; silence is inconclusive. Completeness remains unknown." : "Recent receipt; membership completeness remains unknown.";
      const explanation = node("details", null, "channel-quality");
      explanation.open = expandedChannels.has(channel.login);
      explanation.addEventListener("toggle", () => {
        if (!container.contains(explanation)) return;
        if (explanation.open) expandedChannels.add(channel.login);
        else expandedChannels.delete(channel.login);
      });
      const qualityToggle = node("summary", "Details");
      qualityToggle.dataset.channelAction = JSON.stringify([channel.login, "quality"]);
      explanation.append(qualityToggle, node("span", quality, "secondary-line"));
      state.append(explanation);
      if (room && room.last_positive_at) explanation.append(node("span", `Latest positive receipt: ${timestamp(room.last_positive_at).textContent}`, "secondary-line"));
      const control = (text, action, handler, className = "secondary small") => {
        const result = button(text, handler, className);
        result.dataset.channelAction = JSON.stringify([channel.login, action]);
        if ((pendingChannels.has(channel.login) || stopping) && !["history", "login"].includes(action)) result.setAttribute("aria-disabled", "true");
        return result;
      };
      const actions = node("div", null, "actions-inner");
      if (historical) {
        actions.append(control("Track again", "tracking", () => mutateChannel(channel.login, "track")));
      } else {
        actions.append(control(channel.enabled ? "Pause" : "Resume", "toggle", () => mutateChannel(channel.login, channel.enabled ? "pause" : "resume")));
        const remove = control("Remove tracking", "tracking", () => mutateChannel(channel.login, "remove"), "secondary small danger");
        remove.title = "Stop tracking this channel and retain its stored history";
        actions.append(remove);
      }
      row.append(cell(control(channel.login, "login", () => openHistory("", channel.login), "link-button")), cell(liveState), cell(state), cell(timestamp(channel.last_observed_at), "time"), cell(actions, "actions"));
      return row;
    }, "Channels configured for collection and channels with retained history");
    content.dataset.channelAction = "table";
    container.replaceChildren(content);
    content.scrollLeft = scrollLeft;
    content.scrollTop = scrollTop;
    if (focusKey) {
      const replacement = [...container.querySelectorAll("[data-channel-action]")].find((element) => element.dataset.channelAction === focusKey);
      (replacement || content).focus({ preventScroll: true });
    }
  }

  async function updateChannels() {
    const generation = ++channelsGeneration;
    const data = await api("/api/channels");
    if (generation !== channelsGeneration) return;
    channels = rows(data, "channels");
    channelsLoaded = true;
    renderChannels();
    $("channels-results").classList.remove("stale");
  }

  async function mutateChannel(name, action) {
    if (pendingChannels.has(name) || stopping) return;
    pendingChannels.add(name);
    renderChannels();
    message("channel-message", `Updating ${name}…`);
    try {
      if (action === "track") await api("/api/channels", { method: "POST", body: { login: name, enabled: true } });
      else await api("/api/channels/" + encodeURIComponent(name), { method: action === "remove" ? "DELETE" : "PATCH", body: action === "remove" ? undefined : { enabled: action === "resume" } });
      const result = { track: "Tracking requested", pause: "Collection paused", resume: "Collection resumed", remove: "Tracking removed; stored history retained" }[action];
      message("channel-message", `${name}: ${result}.`, "success");
      try { await updateChannels(); } catch (error) { message("channel-message", `${name}: ${result}. Refresh failed: ${failure(error)}`, "error"); }
      refreshStatus();
    } catch (error) { message("channel-message", failure(error), "error"); }
    finally { pendingChannels.delete(name); renderChannels(); }
  }

  async function addChannels(event) {
    event.preventDefault();
    if ($("add-channels").disabled || stopping) return;
    const original = $("channel-logins").value;
    let names;
    try {
      const tokens = original.trim().split(/[\s,;]+/).filter(Boolean);
      if (!tokens.length) throw new Error("Enter at least one channel login.");
      names = [...new Set(tokens.map((value) => login(value)))];
    } catch (error) { message("channel-message", failure(error), "error"); return; }
    $("add-channels").disabled = true;
    message("channel-message", `Adding ${count(names.length)} channel${names.length === 1 ? "" : "s"}…`);
    try {
      await api("/api/channels", { method: "POST", body: { logins: names, enabled: true } });
      if ($("channel-logins").value === original) $("channel-logins").value = "";
      message("channel-message", `${count(names.length)} unique channel${names.length === 1 ? "" : "s"} submitted for tracking.`, "success");
      try { await updateChannels(); } catch (error) { message("channel-message", "Channels saved. Refresh failed: " + failure(error), "error"); }
      refreshStatus();
    } catch (error) { message("channel-message", failure(error), "error"); }
    finally { $("add-channels").disabled = false; }
  }

  function metric(title, value, detail) {
    const result = node("div", null, "card metric");
    result.append(node("h3", title), node("div", value, "metric-value"));
    if (detail) result.append(node("p", detail));
    return result;
  }

  function detail(list, title, value) {
    list.append(node("dt", title));
    const description = node("dd");
    if (value instanceof Node) description.append(value);
    else description.textContent = value == null || value === "" ? "Not recorded" : String(value);
    list.append(description);
  }

  function diagnosticDetails(diagnostics) {
    if (!diagnostics || typeof diagnostics !== "object") return null;
    const panel = node("details", null, "card");
    panel.append(node("summary", "Local diagnostics"));
    panel.append(node("p", "Diagnostic records include program errors and browser lifecycle events. They do not establish that missing observations were recovered.", "quiet"));
    const persistence = diagnostics.persistence || {};
    const fields = node("dl", null, "detail-list");
    detail(fields, "Diagnostic file status", label(persistence.state || "unknown"));
    detail(fields, "Diagnostic write failures", count(persistence.failure_count));
    detail(fields, "Diagnostic records not queued", count(persistence.dropped_count));
    panel.append(fields);
    const first = diagnostics.first_failure || diagnostics.latest;
    if (!first) panel.append(node("p", "No diagnostic event recorded in this application run."));
    const records = first ? [[diagnostics.first_failure ? "First storage failure" : "Latest diagnostic event", first]] : [];
    if (diagnostics.latest && diagnostics.latest.sequence !== first?.sequence) records.push(["Latest diagnostic event", diagnostics.latest]);
    for (const [heading, record] of records) {
      const fault = node("dl", null, "detail-list");
      panel.append(node("h3", heading));
      detail(fault, "Recorded", timestamp(record.occurred_at_utc));
      detail(fault, "Operation", label(record.operation));
      if (record.event === "community_host_termination") {
        detail(fault, "Browser stop reason", communityStopLabel(record.host_termination?.reason));
        detail(fault, "Stop observed", communityEventTime(record.host_termination?.observed_at_unix_ms));
        panel.append(fault);
        continue;
      }
      detail(fault, "Execution policy", record.job_class == null ? "Not recorded" : label(record.job_class));
      detail(fault, "Category", label(record.category));
      detail(fault, "Elapsed milliseconds", count(record.elapsed_ms));
      detail(fault, "SQLite primary code", record.sqlite_primary_code);
      detail(fault, "SQLite extended code", record.sqlite_extended_code);
      detail(fault, "Query budget interruption requested", record.progress_interrupt_requested === true ? "Yes" : record.progress_interrupt_requested === false ? "No" : "Unknown");
      detail(fault, "SQLite transaction active after operation", record.autocommit_after === true ? "No" : record.autocommit_after === false ? "Yes" : "Unknown");
      panel.append(fault);
    }
    return panel;
  }

  function renderHealth(status) {
    const diagnosticsOpen = healthDiagnostics?.open === true;
    const diagnosticsFocused = healthDiagnostics && healthDiagnostics.contains(document.activeElement);
    collectorStatus = status;
    const tone = ["collecting", "connected", "running"].includes(status.state) ? "good" : ["error", "failed"].includes(status.state) ? "bad" : "warning";
    $("connection-status").textContent = label(status.state);
    $("connection-status").className = "badge " + tone;
    if (stopping) { $("connection-status").textContent = "Stopping"; $("connection-status").className = "badge warning"; }
    const grid = node("div", null, "health-grid");
    const connected = Array.isArray(status.connected_channels) ? status.connected_channels.length : status.connected_channels;
    const enabled = Array.isArray(status.enabled_channels) ? status.enabled_channels.length : status.enabled_channels;
    const readiness = Number.isFinite(connected) && Number.isFinite(enabled) && connected < enabled ? `${count(enabled)} enabled; some channels are joining or unavailable. Check Channels for details.` : `${count(enabled)} enabled for tracking`;
    const storageBusy = status.storage_health === "read_wait_timeout";
    const overview = $("health-overview");
    overview.classList.remove("stale");
    overview.replaceChildren(
      metric("Chat collector", label(status.state), status.last_error || ""),
      metric("Connected channels", count(connected) + " / " + count(enabled)),
      metric("Storage", storageBusy ? "Busy" : status.storage_health === "unavailable" ? "Unavailable" : bytes(status.storage_bytes))
    );
    grid.append(metric("Collector", label(status.state), "Chat collection status"), metric("Connected channels", count(connected), readiness), metric("Local storage", storageBusy ? "Busy" : status.storage_health === "unavailable" ? "Unavailable" : bytes(status.storage_bytes), storageBusy ? "A database read response was delayed; check Database activity." : "SQLite database and reported storage"), metric("Stored events", count(status.observation_count), "Received protocol evidence"), metric("Collection sessions", count(status.session_count), "Sessions do not establish continuous presence"), metric("Retention", "Indefinite", "History survives pause and removal"));
    const details = node("dl", null, "card detail-list");
    detail(details, "App started", timestamp(status.started_at));
    detail(details, "Active session", status.active_session_id == null ? "None" : status.active_session_id);
    detail(details, "Database location", status.storage_path || "Unknown");
    detail(details, "Storage health", badge(storageBusy ? "Read response delayed" : label(status.storage_health), storageBusy ? "warning" : status.storage_health === "unavailable" ? "bad" : status.storage_health === "available" ? "good" : "neutral"));
    detail(details, "Latest collector error", status.last_error || "None reported");
    detail(details, "Evidence scope", status.evidence_scope || "Chat membership observations only; completeness unknown.");
    detail(details, "Available disk space", bytes(status.disk_available_bytes));
    $("storage-warning").hidden = !status.storage_warning;
    $("storage-warning").textContent = status.storage_warning || "";
    $("health-results").replaceChildren(grid, details);
    const diagnostics = diagnosticDetails(status.diagnostics);
    healthDiagnostics = diagnostics;
    if (diagnostics) {
      diagnostics.open = diagnosticsOpen;
      $("health-results").append(diagnostics);
      if (diagnosticsFocused) diagnostics.children[0].focus({ preventScroll: true });
    }
    healthLoaded = true;
    $("health-results").classList.remove("stale");
    $("status-updated").textContent = "Updated " + clock.format(new Date());
  }

  $("health-details").addEventListener("toggle", () => {
    if ($("health-details").open) void refreshStorageActivity();
  });
  let storageActivityLoaded = false;
  async function refreshStorageActivity() {
    const container = $("storage-activity");
    try {
      const data = await api("/api/storage/activity", { timeoutMs: 2000 });
      const activity = data?.activity;
      if (data.port !== Number(location.port) || !Number.isSafeInteger(data.process_id) || data.process_id <= 0 || activity?.schema_version !== 1) throw new Error("Invalid database activity response.");
      const number = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
      const duration = (value) => number(value) === null ? "Unknown" : `${(value / 1000).toFixed(1)} seconds`;
      const safeOperation = (value) => label(communityCode(value));
      const details = node("dl", null, "detail-list");
      const active = activity.active;
      const state = active ? active.job_class === "durable_mutation" ? "Saving data" : active.job_class === "query" ? "Reading data" : "Operation in progress" : "No operation running";
      detail(details, "Current work", state);
      if (active) {
        detail(details, "Operation", safeOperation(active.operation));
        detail(details, "Running for", duration(active.active_age_ms));
        detail(details, "Queue wait before start", duration(active.queue_wait_ms));
      }
      detail(details, "Waiting to start", count(number(activity.waiting_to_start)));
      detail(details, "Waiting for a queue slot", count(number(activity.admission_waiting)));
      detail(details, "Oldest queued work", duration(activity.oldest_queued_age_ms));
      detail(details, "Completed operations", count(number(activity.totals?.succeeded)));
      detail(details, "Timed-out read responses", count(number(activity.totals?.read_response_timeouts)));
      detail(details, "Snapshot updated", clock.format(new Date()));
      container.replaceChildren(details);
      container.classList.remove("stale");
      storageActivityLoaded = true;
    } catch {
      if (!storageActivityLoaded) container.replaceChildren(empty("Database activity is unavailable. Refresh status to try again."));
      container.classList.add("stale");
    }
  }

  function renderMetadata() {
    const available = metadata && metadata.configured;
    $("metadata-state").textContent = available ? label(metadata.state) : "Unknown";
    $("metadata-state").className = "badge " + (available && metadata.state === "ready" ? "good" : "neutral");
    $("metadata-message").textContent = !metadata ? "Unknown — metadata status could not be loaded. Chat evidence remains available." : !available ? "Unknown — broadcast metadata is not configured." : metadata.state === "error" ? "Metadata check failed. " + (metadata.last_error || "Current broadcast state is unknown.") : metadata.last_check_at ? "Latest metadata check: " + timestamp(metadata.last_check_at).textContent + "." : "Waiting for the first metadata check. Current broadcast state is unknown.";
    const item = metadata && Array.isArray(metadata.channels) && searchQuery ? metadata.channels.find((entry) => entry.channel === searchQuery.channel) : null;
    const current = item && !item.stale && ["live", "offline"].includes(item.state) ? item.state : "unknown";
    const reportedState = (value) => value === "offline" ? "Not reported live" : label(value);
    $("channel-broadcast-state").textContent = reportedState(current);
    $("channel-broadcast-state").className = "badge " + (current === "live" ? "good" : "neutral");
    if (item && current !== "unknown") $("broadcast-message").textContent = `${reportedState(current)} according to Twitch metadata checked at ${timestamp(item.checked_at).textContent}. This status comes from metadata, not the chat connection.`;
    else if (item && item.stale && item.last_reported_state) $("broadcast-message").textContent = `Unknown now. The last report was ${reportedState(item.last_reported_state).toLowerCase()} at ${timestamp(item.checked_at).textContent}; that report is stale.`;
    else $("broadcast-message").textContent = "Unknown — no current broadcast metadata is available for this channel. Chat connections cannot establish whether a channel is live.";
  }

  function communityCode(value) {
    return typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value) ? value : "unknown";
  }

  function communityStopLabel(reason) {
    switch (reason) {
      case "shutdown_requested": return "Shutdown requested by Veylurk";
      case "command_channel_closed": return "Browser command channel closed";
      case "proof_window_close": return "Standalone proof window close requested";
      case "source_failure_without_controller": return "Source failed before the browser was ready";
      case "cleanup_unconfirmed": return "Browser cleanup was not confirmed";
      case "startup_failed": return "Browser host startup failed";
      case "message_pump_quit": return "Browser event loop ended";
      case "message_pump_error": return "Browser event loop failed";
      case "native_host_interrupted": return "Browser host was interrupted";
      default: return "Unrecognized stop reason";
    }
  }

  function communityEventTime(value) {
    if (!Number.isSafeInteger(value) || value <= 0) return "Not reported";
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? timestamp(date.toISOString()) : "Not reported";
  }

  function communityPauseExplanation(data) {
    const reason = data.persisted_pause_reason || (data.paused ? data.last_error : null);
    switch (reason) {
      case "cleanup_unconfirmed":
      case "controller_cleanup_unconfirmed": return data.worker_recovery?.state === "awaiting_cleanup"
        ? "Waiting for previous browser processes to exit; automatic recovery will continue after cleanup is confirmed."
        : "Browser cleanup was not confirmed; automatic restart is paused.";
      case "source_denied": return "A generic source pause was retained; its original cause was not recorded.";
      case "authentication_denied": return "Authentication checks paused collection.";
      case "integrity_denied": return "Source integrity checks paused collection.";
      case "challenge_denied": return "A source challenge paused collection.";
      case "rate_limited": return "A source rate limit paused collection.";
      default: return null;
    }
  }

  function communityRecoveryExplanation(recovery) {
    if (!recovery || typeof recovery !== "object") return null;
    switch (recovery.state) {
      case "awaiting_cleanup": return "Waiting for previous browser processes to exit before restarting automatically.";
      case "backoff": return "Automatic browser restart scheduled; no action is needed.";
      case "restarting": return "Restarting the Community browser automatically.";
      case "verifying": return "Browser restarted; waiting for a verified Community sample.";
      case "recovered": return "Automatic recovery completed; Community collection resumed.";
      case "cancelled": return "Automatic recovery was cancelled by a control change.";
      case "blocked": return "Automatic recovery is blocked; check the pause reason.";
      default: return "Recovery state is not recognized.";
    }
  }

  function communityReceiptAfterDiagnostic(data) {
    const observed = data.primary_failure?.observed_at_unix_ms;
    const received = Date.parse(data.last_received_at_utc);
    return Number.isSafeInteger(observed) && observed > 0 && Number.isFinite(received) && received > observed;
  }

  function communityCadence() {
    return $("community-cadence").value === "adaptive" ? "adaptive" : "fixed";
  }

  function updateCommunityIntervalLabel() {
    $("community-interval-label").textContent = communityCadence() === "adaptive" ? "Slow-chat / unknown-count interval (seconds)" : "Interval per channel (seconds)";
  }

  function communityInterval(value, fallback = "Not measured") {
    return Number.isFinite(value) && value >= 0 ? `${count(value)} seconds` : fallback;
  }

  function communityCadenceTable(channels) {
    const basisLabels = {
      fixed: "Fixed interval",
      adaptive: "Adjusted from Community response counts",
      no_sample: "Waiting for the first response",
      missing_reported_count: "Fallback: total chat count was not reported",
      zero_reported_count: "Fallback: reported total is zero",
      no_viewer_rows: "Fallback: no accounts in the Viewer category",
      inconsistent_counts: "Fallback: response counts do not agree",
    };
    const result = table(["Channel", "Calculated target", "Actual interval", "Basis / response counts", "Failures", "Next eligible", "Latest local receipt"], channels.slice(0, 50), (channel) => {
      const row = node("tr");
      const basis = node("div", basisLabels[channel.cadence_basis] || "Cadence basis not reported");
      basis.append(node("span", `${count(channel.viewer_category_rows)} Viewer-category rows / ${count(channel.reported_chatters)} reported chat accounts`, "secondary-line"));
      row.append(cell(channel.channel), cell(communityInterval(channel.effective_interval_seconds, "Not reported")), cell(communityInterval(channel.achieved_interval_seconds)), cell(basis), cell(count(channel.failures), "number"), cell(channel.next_eligible_at_utc ? timestamp(channel.next_eligible_at_utc) : "Not scheduled", "time"), cell(timestamp(channel.last_received_at_utc), "time"));
      return row;
    }, "Per-channel Community cadence · calculated targets and measured intervals · actual intervals can be longer");
    result.classList.add("community-cadence-table");
    return result;
  }

  function renderCommunity(data, updateSettings = true) {
    communityStatus = data;
    if (updateSettings && data.settings && typeof data.settings.enabled === "boolean" && Number.isInteger(data.settings.target_interval_seconds)) {
      communitySettings = { ...data.settings, cadence_mode: data.settings.cadence_mode === "adaptive" ? "adaptive" : "fixed" };
      if (!communityDirty && !communitySaving) {
        $("community-enabled").value = String(communitySettings.enabled);
        $("community-interval").value = String(communitySettings.target_interval_seconds);
        $("community-cadence").value = communitySettings.cadence_mode;
      }
    }
    updateCommunityIntervalLabel();
    $("community-save").disabled = !communitySettings || communitySaving || stopping;
    $("community-login").disabled = communitySaving || stopping;
    $("community-resume").disabled = communitySaving || stopping || !data.paused || !communitySettings || !communitySettings.enabled;
    const integrityWait = !data.paused && data.state === "integrity_cooldown";
    const integrityRecheck = !data.paused && data.state === "integrity_recheck";
    $("community-state").textContent = data.paused ? "Paused — explicit resume required"
      : integrityRecheck ? "Automatic recheck scheduled"
      : integrityWait ? "Temporary outage · automatic retry scheduled" : label(communityCode(data.state));
    const recoveredDiagnostic = communityReceiptAfterDiagnostic(data);
    const retainedError = !data.paused && recoveredDiagnostic && data.last_error === data.primary_failure?.code;
    $("community-state").className = "badge " + (data.last_error && !retainedError ? "warning" : data.paused ? "neutral" : data.settings && data.settings.enabled ? "good" : "neutral");
    const summary = node("dl", null, "detail-list");
    const pauseExplanation = communityPauseExplanation(data);
    if (pauseExplanation) detail(summary, "Pause reason", pauseExplanation);
    if (integrityRecheck) detail(summary, "Automatic recheck", data.next_due_at_utc
      ? "Unclassified integrity error. Next check at " + timestamp(data.next_due_at_utc) + ". Repeated errors extend the wait up to 8 hours."
      : "Waiting for a selected channel.");
    if (integrityWait) detail(summary, "Automatic retry", data.next_due_at_utc
      ? "Twitch integrity service temporarily unavailable. Next attempt " + timestamp(data.next_due_at_utc)
      : "Waiting for a selected channel.");
    if (data.persisted_pause_reason) detail(summary, "Saved pause code", communityCode(data.persisted_pause_reason));
    detail(summary, "Selected channels", count(data.selected_channels));
    detail(summary, "Delayed channels", count(data.delayed_channels));
    detail(summary, "Active channel", data.active_channel || "None");
    detail(summary, "Next channel", data.next_channel || "Not scheduled");
    detail(summary, "Next job due", data.next_due_at_utc ? timestamp(data.next_due_at_utc) : "Not scheduled");
    detail(summary, "Latest local receipt", data.last_received_at_utc ? timestamp(data.last_received_at_utc) : "Not recorded");
    detail(summary, "Latest achieved interval", Number.isFinite(data.achieved_interval_seconds) ? `${communityInterval(data.achieved_interval_seconds)} · ${data.last_received_channel || "channel not reported"}` : "Not measured");
    detail(summary, "Global start gap", `${count(data.global_start_gap_seconds)} seconds minimum between job starts`);
    detail(summary, "Latest returned accounts", count(data.last_returned_accounts));
    detail(summary, "Browser shutdown confirmation", data.cleanup_confirmed === true ? "Confirmed" : data.cleanup_confirmed === false ? "Not confirmed" : "Not reported");
    detail(summary, retainedError ? "Retained error code (later receipt succeeded)" : "Current error code", data.last_error ? communityCode(data.last_error) : "None");
    if (data.primary_failure) {
      const diagnosticLabel = recoveredDiagnostic ? "Retained source diagnostic (later receipt succeeded)" : data.last_error === data.primary_failure.code ? "Current source diagnostic" : "Retained source diagnostic (current relevance unconfirmed)";
      detail(summary, diagnosticLabel, `${communityCode(data.primary_failure.code)} · ${communityCode(data.primary_failure.stage)}`);
      if (data.primary_failure.code === "integrity_denied") {
        const signal = data.primary_failure.integrity_signal;
        const explanation = signal === "explicit_failure" ? "Twitch reported an integrity check failure."
          : signal === "explicit_denial" ? "Twitch explicitly denied access or required an integrity check."
          : signal === "challenge" ? "Twitch requested an integrity challenge. Collection is paused."
          : signal === "error_code" ? "The Twitch error code mentions integrity."
          : signal === "message" ? "The Twitch error message mentions integrity."
          : signal === "other_field" ? "Only an auxiliary error field matched. The cause is unconfirmed."
          : null;
        if (explanation) detail(summary, "Integrity diagnostic", explanation);
      }
      detail(summary, "Source diagnostic recorded", communityEventTime(data.primary_failure.observed_at_unix_ms));
    }
    if (data.cleanup_diagnostics) {
      detail(summary, "Latest browser cleanup in this run", data.cleanup_diagnostics.confirmed === true ? "Confirmed" : "Not confirmed");
    }
    if (data.host_termination) {
      detail(summary, "Browser stop reason", communityStopLabel(data.host_termination.reason));
      detail(summary, "Browser stop recorded", communityEventTime(data.host_termination.observed_at_unix_ms));
    }
    if (data.worker?.failure) {
      const failures = {
        start: "The browser process could not start.",
        not_created: "The browser process could not start; no process was created.",
        unexpected_exit: "The browser process exited unexpectedly.",
        browser_process: "An embedded browser process failed.",
        cleanup_unconfirmed: "The previous browser shutdown could not be confirmed.",
        protocol: "Communication with the browser process failed.",
        stalled: "The browser process stopped responding.",
        shutdown_timeout: "The browser process did not close in time.",
      };
      const contained = data.worker.containment_confirmed === true && data.worker.worker_tree_exited === true;
      detail(summary, "Browser process failure", Object.hasOwn(failures, data.worker.failure) ? failures[data.worker.failure] : "An unrecognized browser process failure occurred.");
      detail(summary, "Browser failure contained", data.worker.failure === "not_created" ? "No browser process was created." : contained ? "Confirmed; all browser worker processes exited." : "Not confirmed.");
      const exitCode = data.worker.exit_code;
      if (Number.isSafeInteger(exitCode) && exitCode >= 0 && exitCode <= 0xffffffff) {
        detail(summary, "Browser exit code", `0x${exitCode.toString(16).toUpperCase().padStart(8, "0")}`);
      }
      if (!data.worker_recovery) {
        detail(summary, "Community recovery", contained ? "Restart Veylurk, then choose Resume for Community collection." : "Close Veylurk and confirm its browser processes have exited before restarting.");
      }
    }
    const recoveryExplanation = communityRecoveryExplanation(data.worker_recovery);
    if (recoveryExplanation) {
      const recovery = data.worker_recovery;
      detail(summary, "Community recovery", recoveryExplanation);
      detail(summary, "Consecutive browser failures", count(recovery.attempts));
      detail(summary, "Next automatic restart", typeof recovery.next_retry_at_utc === "string" && Number.isFinite(Date.parse(recovery.next_retry_at_utc)) ? timestamp(recovery.next_retry_at_utc) : "Not scheduled");
      if (recovery.cleanup_confirmed === false && recovery.last_fault?.worker?.failure !== "not_created") detail(summary, "Previous browser shutdown", "Not confirmed for the previous worker.");
      const previous = recovery.last_fault?.worker;
      const exitCode = previous?.exit_code;
      if ((!data.worker?.failure || data.worker.process_id !== previous?.process_id) && Number.isSafeInteger(exitCode) && exitCode >= 0 && exitCode <= 0xffffffff) {
        detail(summary, "Previous browser exit code", `0x${exitCode.toString(16).toUpperCase().padStart(8, "0")}`);
      }
    }
    if (data.window_dismissal && Number.isSafeInteger(data.window_dismissal.count) && data.window_dismissal.count > 0) {
      detail(summary, "Helper window dismissals", `${count(data.window_dismissal.count)} · window minimized`);
    }
    const oldTable = $("community-status").querySelector(".table-wrap");
    const tableScroll = oldTable ? oldTable.scrollLeft : 0;
    const tableFocused = oldTable && document.activeElement === oldTable;
    const channelRows = Array.isArray(data.channels) ? data.channels : null;
    const cadence = channelRows && channelRows.length ? communityCadenceTable(channelRows) : node("p", channelRows ? "No per-channel cadence has been reported yet." : "Per-channel cadence is not reported by this app version.", "table-note");
    const recoveryPending = ["awaiting_cleanup", "backoff", "restarting", "verifying", "blocked"].includes(data.worker_recovery?.state);
    if (data.paused && !$("community-options").open && !lastCommunityPaused) $("community-options").open = true;
    lastCommunityPaused = data.paused;
    const warning = pauseExplanation || (recoveryPending && recoveryExplanation) ||
      (!retainedError && data.last_error && label(communityCode(data.last_error)));
    $("community-alert").hidden = !warning;
    $("community-alert").textContent = warning || "";
    const overview = $("community-overview");
    overview.classList.remove("stale");
    overview.replaceChildren(
      node("span", "Latest sample · " + (data.last_received_at_utc ? timestamp(data.last_received_at_utc).textContent : "None yet")),
      node("span", "Next · " + (data.next_channel || "Not scheduled")),
      node("span", count(data.selected_channels) + " selected"),
      node("span", count(data.delayed_channels) + " delayed")
    );
    const diagnostics = node("details", null, "fold");
    diagnostics.open = $("community-status").children[1]?.open === true;
    diagnostics.append(node("summary", "Browser and collection details"), summary);
    const refocus = $("community-status").children[1]?.contains(document.activeElement);
    const tableTop = oldTable?.scrollTop || 0;
    $("community-status").replaceChildren(cadence, diagnostics);
    if (refocus) diagnostics.children[0].focus({ preventScroll: true });
    cadence.scrollTop = tableTop;
    if (channelRows && channelRows.length) { cadence.scrollLeft = tableScroll; if (tableFocused) cadence.focus({ preventScroll: true }); }
    $("community-status").classList.remove("stale");
    $("community-status").setAttribute("aria-busy", "false");
  }

  async function changeCommunity(action) {
    if (communitySaving || stopping) return;
    let submitted = null;
    if (action === "settings") {
      const interval = Number($("community-interval").value);
      if (!Number.isInteger(interval) || interval < 30 || interval > 86400) {
        message("community-settings-message", "Enter a whole target interval from 30 to 86400 seconds.", "error"); return;
      }
      if (!communitySettings) return;
      submitted = { enabled: $("community-enabled").value === "true", target_interval_seconds: interval, cadence_mode: communityCadence() };
    }
    communitySaving = true;
    communityGeneration += 1;
    for (const id of ["community-save", "community-login", "community-resume"]) $(id).disabled = true;
    message("community-settings-message", action === "login" ? "Requesting Twitch sign-in; Community collection will pause…" : action === "resume" ? "Requesting explicit resume…" : "Saving Community settings…");
    try {
      const response = await api("/api/community/" + action, { method: action === "settings" ? "PATCH" : "POST", body: submitted || {} });
      if (response.accepted !== true && !(action === "settings" && typeof response.enabled === "boolean" && Number.isInteger(response.target_interval_seconds))) throw new Error("The local app did not acknowledge this Community request. Refresh status to check its state.");
      if (submitted) communityDirty = $("community-enabled").value !== String(submitted.enabled) || Number($("community-interval").value) !== submitted.target_interval_seconds || communityCadence() !== submitted.cadence_mode;
      message("community-settings-message", action === "login" ? "Sign-in requested in the application-owned Twitch window. Collection remains paused until you explicitly resume." : action === "resume" ? "Resume requested. Check the Community status above." : communityDirty ? "Settings saved. Your newer changes are not saved yet." : "Community settings saved. Stored receipts are retained.", communityDirty ? "warning" : "success");
    } catch (error) { message("community-settings-message", failure(error), "error"); }
    finally {
      communitySaving = false;
      if (communityStatus) renderCommunity(communityStatus, false);
      if (refreshInProgress) communityRefreshRequested = true;
      else refreshStatus();
    }
  }

  async function refreshCommunityStatus() {
    const communityRequestGeneration = communityGeneration;
    const [response] = await Promise.allSettled([api("/api/community/status")]);
    if (communityRequestGeneration !== communityGeneration) communityRefreshRequested = true;
    else if (response.status === "fulfilled") renderCommunity(response.value);
    else {
      $("community-alert").hidden = true;
      $("community-state").textContent = "Status unavailable";
      $("community-state").className = "badge warning";
      $("community-status").classList.add("stale");
      $("community-overview").classList.add("stale");
      $("community-status").setAttribute("aria-busy", "false");
      if (!communityStatus) $("community-status").replaceChildren(empty("Community status is unavailable. Refresh status to retry. Stored IRC history remains available."));
      $("community-save").disabled = !communitySettings || communitySaving || stopping;
    }
  }

  async function refreshStatus(force = false) {
    if (stopped && !force) return;
    if (refreshInProgress) return;
    refreshInProgress = true;
    $("refresh-status").setAttribute("aria-disabled", "true");
    $("refresh-status").setAttribute("aria-busy", "true");
    const policyGeneration = settingsGeneration;

    // This memory-only response renders independently of slower stored-history reads.
    if ($("health-details").open && !$("section-health").hidden) void refreshStorageActivity();
    const results = await Promise.allSettled([api("/api/status"), updateChannels(), api("/api/metadata/status"), api("/api/settings"), refreshCommunityStatus()]);
    const errors = [];
    if (results[0].status === "fulfilled") {
      if (stopped) {
        stopped = false; stopping = false;
        $("stopped-message").hidden = true;
        $("stop-app").disabled = false; $("confirm-stop").disabled = false; $("cancel-stop").disabled = false;
        $("add-channels").disabled = false; $("save-settings").disabled = settingsSaving;
        message("stop-message", "The local app is reachable again. Collection status is shown above.");
      }
      renderHealth(results[0].value);
    }
    else {
      collectorStatus = null;
      if (stopping) {
        stopped = true;
        $("connection-status").textContent = "App unreachable after stop request";
        $("connection-status").className = "badge neutral";
        $("stopped-message").textContent = "Veylurk is no longer reachable after the stop request. Restart the app to resume collection. Stored history is retained.";
      } else {
      $("connection-status").textContent = "Status unavailable";
      $("connection-status").className = "badge bad";
      }
      if (!healthLoaded) $("health-results").replaceChildren(empty("Collection status is unavailable. Use Refresh status to retry."));
      $("health-results").classList.add("stale");
      $("health-overview").classList.add("stale");
      errors.push("Collection status: " + failure(results[0].reason));
    }
    if (results[1].status === "rejected") {
      if (!channelsLoaded) $("channels-results").replaceChildren(empty("Channel list is unavailable. Use Refresh status to retry."));
      $("channels-results").classList.add("stale");
      errors.push("Channel list: " + failure(results[1].reason));
    }
    metadata = results[2].status === "fulfilled" ? results[2].value : null;
    renderMetadata();
    if (results[3].status === "fulfilled") {
      if (policyGeneration === settingsGeneration) {
        settings = results[3].value;
        if (!settingsDirty && !settingsSaving) $("collection-mode").value = settings.collection_mode === "live_only" ? "live_only" : "all";
      }
    } else if (!settings) message("settings-message", "Collection policy is unavailable. " + failure(results[3].reason), "error");
    renderChannels();
    $("app-message").hidden = !errors.length || stopping;
    $("app-message").textContent = errors.length ? errors.join(" ") + " Previously loaded data may be stale. Use Refresh status to retry." : "";
    $("app-message").className = "notice error";
    $("channels-results").setAttribute("aria-busy", "false");
    $("health-results").setAttribute("aria-busy", "false");
    $("refresh-status").removeAttribute("aria-disabled");
    $("refresh-status").setAttribute("aria-busy", "false");
    refreshInProgress = false;
    if (communityRefreshRequested) { communityRefreshRequested = false; refreshStatus(); }
  }

  // Each view owns its cursor and generation so late replies cannot replace a newer search.
  function pagedView(prefix, fetchPage, renderPage, offsetMode = false, cursorKey = "next_before") {
    const state = { query: null, positions: [offsetMode ? 0 : null], index: 0, next: null, generation: 0, loading: false, loaded: false, dirty: false, cancelPending: null };
    const result = $(prefix + "-results");
    const pagination = $(prefix + "-pagination");
    const previous = $(prefix + "-previous");
    const next = $(prefix + "-next");
    function controls() {
      pagination.hidden = !state.loaded || (!state.index && state.next === null);
      previous.disabled = state.loading || state.dirty || state.index === 0;
      next.disabled = state.loading || state.dirty || state.next === null;
      $(prefix + "-page").textContent = `Page ${state.index + 1}`;
    }
    async function load(index, position, replacement = null) {
      if (state.cancelPending) state.cancelPending();
      const generation = ++state.generation;
      const query = replacement || state.query;
      state.loading = true;
      result.setAttribute("aria-busy", "true");
      result.classList.toggle("stale", state.loaded);
      if (!state.loaded) result.replaceChildren(empty("Loading…"));
      message(prefix + "-message", "Loading…");
      controls();
      try {
        const data = await fetchPage(query, position);
        if (generation !== state.generation) return;
        if (replacement && state.dirty) return false;
        const content = renderPage(data, query);
        if (replacement) {
          state.query = replacement;
          state.positions = [position];
        }
        state.cancelPending = typeof content.cancelPending === "function" ? content.cancelPending : null;
        const candidate = offsetMode ? (data.has_more ? data.next_offset : null) : data[cursorKey];
        state.next = Number.isSafeInteger(candidate) && candidate >= 0 && (position === null || candidate !== position) ? candidate : null;
        state.index = index;
        state.positions[index] = position;
        state.loaded = true;
        result.replaceChildren(content);
        result.classList.toggle("stale", state.dirty);
        message(prefix + "-message", state.dirty ? "Filters changed. Submit the search to update these results." : "", state.dirty ? "warning" : "");
        if (typeof content.afterAttach === "function") content.afterAttach();
        return true;
      } catch (error) {
        if (generation !== state.generation) return;
        if (replacement && state.loaded && !state.dirty) result.classList.remove("stale");
        if (!state.loaded) {
          const retry = button("Retry", () => {
            if (generation === state.generation && !state.dirty && !state.loading) load(index, position);
          }, "secondary small");
          const hint = empty("Results unavailable. ");
          hint.append(retry);
          result.replaceChildren(hint);
        }
        message(prefix + "-message", failure(error) + (replacement ? " The previous range is still visible." : state.loaded ? " The previous page remains below; it may be stale." : ""), "error");
        return false;
      } finally {
        if (generation === state.generation) {
          state.loading = false;
          result.setAttribute("aria-busy", "false");
          controls();
        }
      }
    }
    previous.addEventListener("click", () => { if (!state.loading && !state.dirty && state.index > 0) load(state.index - 1, state.positions[state.index - 1]); });
    next.addEventListener("click", () => { if (!state.loading && !state.dirty && state.next !== null) load(state.index + 1, state.next); });
    return {
      replace(query) {
        if (state.dirty || state.loading) return Promise.resolve(false);
        return load(0, offsetMode ? 0 : null, { ...query });
      },
      reset(query) {
        state.query = { ...query };
        state.positions = [offsetMode ? 0 : null];
        state.index = 0; state.next = null; state.loaded = false; state.dirty = false;
        return load(0, state.positions[0]);
      },
      clear() {
        if (state.cancelPending) state.cancelPending();
        state.cancelPending = null;
        state.generation += 1; state.query = null; state.loaded = false; state.loading = false;
        state.next = null; state.index = 0; state.dirty = false;
        result.replaceChildren(); result.setAttribute("aria-busy", "false"); result.classList.remove("stale");
        message(prefix + "-message", ""); controls();
      },
      markStale() { if (state.query) { if (state.cancelPending) state.cancelPending(); state.dirty = true; result.classList.add("stale"); message(prefix + "-message", "Filters changed. Submit the search to update these results.", "warning"); controls(); } },
    };
  }

  const eventMeaning = {
    names: "Account listed in a received membership response; the list may be partial or delayed.",
    join: "Chat membership JOIN received; not a verified arrival time.",
    part: "Chat membership PART received; not a verified departure time.",
    names_end: "Membership response terminator; does not prove a complete list or an empty channel.",
  };

  function evidenceSource(id) {
    return ["irc", "community"].includes($(id).value) ? $(id).value : "all";
  }

  async function fetchCommunityReceipts(query, before) {
    const data = await api(url("/api/community/receipts", { account: query.account, channel: query.channel, broadcast_id: query.broadcast_id, from_utc: query.from, to_utc: query.to, before_member_id: before, limit: Math.min(100, query.limit || 100) }));
    if (rows(data, "rows").length > 100) throw new Error("The local app returned too many Community receipts for one page.");
    if (data.next_before_member_id != null && (!Number.isSafeInteger(data.next_before_member_id) || data.next_before_member_id <= 0 || data.next_before_member_id === before)) throw new Error("The local app returned an invalid Community receipt cursor.");
    return data;
  }

  function communityReceiptText(receipt) {
    return `Community source · account ${receipt.account} · channel ${receipt.channel} · received locally ${timelineText(receipt.received_at_utc)} · sample ${receipt.sample_id} · member receipt ${receipt.member_id} · job ${receipt.job_id}. Server freshness unknown; no interval or departure is established`;
  }

  function communityRoles(mask) {
    if (!Number.isInteger(mask) || mask < 0) return "Unknown";
    const roles = [[1, "Broadcaster"], [2, "Staff"], [4, "Moderator"], [8, "VIP"], [16, "Chatbot"], [32, "Viewer"]].filter(([bit]) => (mask & bit) !== 0).map(([, name]) => name);
    if (mask > 63) roles.push("Unrecognized role bits");
    return roles.join(", ") || "No role reported";
  }

  function communityReceiptTable(data) {
    const receipts = rows(data, "rows");
    if (!receipts.length) return empty("No matching Community receipts are stored. Missing receipts do not establish absence or an empty channel.");
    return table(["Received locally", "Channel / account", "Source / sample", "Returned response", "Provenance"], receipts, (receipt) => {
      const row = node("tr");
      const identity = node("div");
      identity.append(historyLink(receipt.channel, "", receipt.channel), node("span", null, "secondary-line"));
      identity.children[1].append(historyLink(receipt.account, receipt.account, receipt.channel));
      const source = node("div"); source.append(badge("Community"), node("span", `Sample ${receipt.sample_id} · member ${receipt.member_id}`, "secondary-line"));
      const response = node("div", `${count(receipt.returned_accounts)} returned accounts · ${count(receipt.reported_chatters)} reported chatters`);
      response.append(node("span", "Account roles: " + communityRoles(receipt.roles), "secondary-line"));
      const provenance = node("details", null, "evidence-details"); provenance.append(node("summary", "Receipt details"));
      const list = node("dl");
      detail(list, "Source", "Community"); detail(list, "Receipt time (UTC)", receipt.received_at_utc);
      detail(list, "Sample started (UTC)", receipt.started_at_utc); detail(list, "Sample ID", receipt.sample_id);
      detail(list, "Member receipt ID", receipt.member_id); detail(list, "Run ID", receipt.run_id); detail(list, "Job ID", receipt.job_id);
      detail(list, "Transport", receipt.provenance && receipt.provenance.transport || "Not recorded");
      detail(list, "Server freshness", "Unknown");
      for (const [key, title] of [["broadcasters", "Broadcasters"], ["staff", "Staff"], ["moderators", "Moderators"], ["vips", "VIPs"], ["chatbots", "Chatbots"], ["viewers", "Viewers"]]) detail(list, "Returned category · " + title, count(receipt.categories && receipt.categories[key]));
      const provenanceData = receipt.provenance || {};
      detail(list, "Request after trigger verified", provenanceData.request_after_trigger_verified === true ? "Yes" : "Not verified");
      for (const [key, title] of [["from_disk_cache", "Disk cache reported"], ["from_service_worker", "Service worker reported"], ["from_prefetch_cache", "Prefetch cache reported"], ["served_from_cache_event", "Cache event reported"]]) detail(list, title, provenanceData[key] === true ? "Yes" : provenanceData[key] === false ? "No" : "Unknown");
      detail(list, "Evidence limit", "An account in one returned response. No viewing, interval, departure, or completeness is established.");
      provenance.append(list);
      row.append(cell(exactTime(receipt.received_at_utc), "time"), cell(identity), cell(source), cell(response), cell(provenance));
      return row;
    }, `${count(receipts.length)} Community account receipts on this page · newest local receipts first · independent of IRC event pages`);
  }

  const communityView = pagedView("community", fetchCommunityReceipts, communityReceiptTable, false, "next_before_member_id");
  const broadcastCommunityView = pagedView("broadcast-community", fetchCommunityReceipts, communityReceiptTable, false, "next_before_member_id");

  function eventTable(data) {
    const events = rows(data, "observations");
    if (!events.length) return empty("No matching events are stored. This does not prove the account was absent or the channel was empty.");
    return table(["Received locally", "Channel", "Account", "Event", "Evidence"], events, (event) => {
      const row = node("tr");
      const explanation = node("details", null, "evidence-details");
      explanation.append(node("summary", "Details"));
      const list = node("dl");
      detail(list, "Meaning", eventMeaning[event.kind] || "Unrecognized stored protocol event.");
      detail(list, "Receipt time (UTC)", event.received_at);
      detail(list, "Source", event.source === "twitch_irc" ? "Twitch IRC membership" : event.source || "Twitch IRC membership");
      detail(list, "Collection session", event.session_id);
      detail(list, "Stored event ID", event.id);
      explanation.append(list);
      const eventLabel = event.kind === "names_end" ? "NAMES end" : String(event.kind || "Unknown").toUpperCase();
      row.append(cell(timestamp(event.received_at), "time"), cell(historyLink(event.channel, "", event.channel)), cell(event.account ? historyLink(event.account, event.account, "") : node("span", "Protocol only", "quiet")), cell(badge(eventLabel)), cell(explanation));
      return row;
    }, `${count(events.length)} stored events on this page · newest receipts first`);
  }

  const eventsView = pagedView("search", (query, before) => api(url("/api/search", { ...query, before })), eventTable);
  const relationshipsView = pagedView("relationships", (query, offset) => api(url("/api/relationships", { ...query, offset })), (data) => {
    const relationships = rows(data, "relationships");
    if (!relationships.length) return empty("No matching account/channel relationships are stored.");
    return table(["Channel", "Account", "First receipt", "Latest receipt", "Events", "Inspect"], relationships, (item) => {
      const row = node("tr");
      row.append(cell(historyLink(item.channel, "", item.channel)), cell(historyLink(item.account, item.account, "")), cell(timestamp(item.first_observed_at), "time"), cell(timestamp(item.last_observed_at), "time"), cell(count(item.observation_count), "number"), cell(button("This pair", () => openHistory(item.account, item.channel))));
      return row;
    }, `${count(relationships.length)} account/channel pairs on this page · includes only retained evidence`);
  }, true);

  const sessionsView = pagedView("sessions", (query, before) => api(url("/api/channels/" + encodeURIComponent(query.channel) + "/history", { limit: query.limit, from: query.from, to: query.to, before })), (data) => {
    const sessions = rows(data, "sessions");
    if (!sessions.length) return empty("No collection sessions are stored for this channel.");
    return table(["Session", "Collection started", "Collection ended", "End reason", "Stored events"], sessions, (session) => {
      const row = node("tr");
      const ended = session.end_uncertain ? badge("Unknown — interrupted", "warning") : session.ended_at ? timestamp(session.ended_at) : badge("No end recorded");
      const reason = node("div", session.end_reason ? label(session.end_reason) : "Not recorded");
      if (session.end_uncertain && session.closed_recorded_at) {
        const recovery = node("span", "Recovery recorded: ", "secondary-line");
        recovery.append(timestamp(session.closed_recorded_at));
        reason.append(recovery);
      }
      row.append(cell(session.id, "session-id"), cell(timestamp(session.started_at), "time"), cell(ended, "time"), cell(reason), cell(count(session.observation_count), "number"));
      return row;
    }, "Separate collection sessions · interrupted end times are unknown · recovery times are labeled separately");
  });

  function svgElement(tag, attributes = {}, text) {
    const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function exactTime(value) {
    const result = node("span");
    result.append(timestamp(value));
    const date = new Date(value);
    if (value && Number.isFinite(date.getTime())) result.append(node("span", date.toISOString(), "timeline-exact-time"));
    return result;
  }

  function timelineText(value) {
    const date = new Date(value);
    return value && Number.isFinite(date.getTime()) ? `${timelineClock.format(date)} (${date.toISOString()})` : "Unknown time";
  }

  const timelineRangeLabel = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });
  const timelinePresets = [7, 14, 28, 30, 56, 90];

  async function fetchTimeline(query, before) {
    // Without an account the server can only put Community samples on the axis.
    if (!query.account) query.source = "community";
    const request = (from, range) => api(url("/api/timeline", { account: query.account, channel: query.channel, broadcast_id: query.broadcast_id, from, to: query.to, range, limit: 25, before }));
    const allHistory = query.range === "all";
    let data = await request(query.from, query.range);
    if (allHistory && query.timelineMinimumFrom && Date.parse(data.effective_range?.from) > Date.parse(query.timelineMinimumFrom)) {
      // The earliest retained receipt can be newer than the existing axis.
      data = await request(query.timelineMinimumFrom);
    }
    const range = data.effective_range;
    if (!range || !Number.isFinite(Date.parse(range.from)) || !Number.isFinite(Date.parse(range.to)) || Date.parse(range.to) < Date.parse(range.from)) throw new Error("The local app returned an invalid timeline period.");
    if (query.timelineRangeFixed && (Date.parse(query.from) !== Date.parse(range.from) || Date.parse(query.to) !== Date.parse(range.to))) throw new Error("The timeline period changed unexpectedly. Search again to refresh its axis.");
    // Keep the same axis on every page, including when the first query used default bounds.
    query.from = range.from; query.to = range.to;
    delete query.range;
    if (allHistory) query.timelineAllHistory = true;
    query.timelineRangeFixed = true;
    query.timelineBefore = before;
    data.community_receipts = [];
    data.community_next = null;
    if (query.source !== "irc" && Date.parse(range.to) > Date.parse(range.from)) {
      try {
        const community = await fetchCommunityReceipts({ ...query, limit: 100 }, null);
        data.community_receipts = rows(community, "rows");
        const cursor = community.next_before_member_id;
        if (cursor != null && (!Number.isSafeInteger(cursor) || cursor <= 0)) throw new Error("The local app returned an invalid Community receipt cursor.");
        data.community_next = cursor ?? null;
      } catch (error) { data.community_error = failure(error); }
    }
    if (query.source === "community") { data.has_more = false; data.next_before = null; }
    return data;
  }

  const modelFields = [
    ["connected_minutes", "Assumed connected duration (minutes)", 60, 5, 1440, "Mean connected duration assumed by the transition model; not measured attendance."],
    ["disconnected_minutes", "Assumed disconnected duration (minutes)", 720, 30, 10080, "Mean disconnected duration assumed by the model; not learned from this account."],
    ["detection_scale", "Detection scale", 0.5, 0.05, 1, "Assumed scaling of response inclusion. Actual detection rate and population coverage are unknown."],
    ["false_report_ratio", "False-report ratio", 0.01, 0.0001, 0.1, "Assumed relative false-report rate. This setting is not empirically calibrated."],
    ["lag_seconds", "Assumed receipt lag (seconds)", 30, 0, 300, "Assumed response lag; actual server freshness remains unknown."],
    ["max_gap_seconds", "Maximum supported gap (seconds)", 3600, 60, 21600, "Larger observation gaps remain unknown. This is a modeling rule, not a collection guarantee."],
  ];
  const modelClasses = { estimated_present: "Estimated present under the model", estimated_absent: "Estimated absent under the model", uncertain: "Model uncertain", unknown: "Model unknown" };
  const modelStatuses = { ok: "Model evaluations available", no_data: "No successful samples in the model context", insufficient_data: "Insufficient usable observations", role_unsupported: "Account role is unsupported by this model", input_limit: "Input limit reached; no partial estimates shown", analysis_busy: "Analysis busy; retry explicitly", analysis_timeout: "Analysis deadline reached; no partial estimates shown" };
  const modelCounters = [["successful_in_context", "Successful samples in context"], ["attempts_in_id_span", "Attempts in source ID span"], ["eligible_observations", "Eligible observations"], ["target_positive_receipts", "Target positive receipts"], ["segments", "Temporal segments"], ["modeled_segments", "Modeled segments"]];

  function modelParameters(draft) {
    return Object.fromEntries(modelFields.map(([key, title, fallback, min, max]) => {
      const raw = draft && draft[key] !== undefined ? draft[key] : fallback;
      const value = typeof raw === "string" && raw.trim() === "" ? NaN : Number(raw);
      if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${title} must be a finite number from ${min} to ${max}.`);
      return [key, value];
    }));
  }

  function modelInstant(value) {
    const milliseconds = Date.parse(value);
    const fraction = typeof value === "string" && value.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/);
    return milliseconds + (fraction ? (Number("0." + fraction[1]) * 1000) % 1 : 0);
  }

  function validateCommunityModel(data, query, channel, parameters) {
    const invalid = () => { throw new Error("The local app returned an invalid or mismatched Community model response. No estimates are drawn."); };
    const range = data.effective_range;
    const rangeStart = modelInstant(query.from), rangeEnd = modelInstant(query.to);
    if (data.model_version !== "community_presence_v1" || data.calibration_status !== "uncalibrated" || data.probability_kind !== "model_based_pointwise" || data.inference !== "historical_smoother" || data.threshold !== 0.99 || data.left_censored !== true || data.account !== query.account || data.channel !== channel || (query.broadcast_id != null && data.broadcast_id !== query.broadcast_id) || !range || modelInstant(range.from) !== rangeStart || modelInstant(range.to) !== rangeEnd) invalid();
    if (!data.context_range || !Number.isFinite(Date.parse(data.context_range.from)) || !Number.isFinite(Date.parse(data.context_range.to)) || !Number.isFinite(Date.parse(data.as_of)) || !Number.isFinite(Date.parse(data.generated_at))) invalid();
    if (typeof data.complete !== "boolean" || !Object.hasOwn(modelStatuses, data.status) || !Array.isArray(data.cells) || data.cells.length > 2048 || !Number.isInteger(data.sensitivity_scenarios) || data.sensitivity_scenarios < 0 || data.sensitivity_scenarios > 65) invalid();
    if (!data.parameters || modelFields.some(([key]) => data.parameters[key] !== parameters[key])) invalid();
    if (!data.sample_counts || modelCounters.some(([key]) => !Number.isSafeInteger(data.sample_counts[key]) || data.sample_counts[key] < 0)) invalid();
    if (!data.excluded_reason_counts || Array.isArray(data.excluded_reason_counts) || Object.entries(data.excluded_reason_counts).length > 32 || Object.entries(data.excluded_reason_counts).some(([key, value]) => !/^[a-z][a-z0-9_]{0,80}$/.test(key) || !Number.isSafeInteger(value) || value < 0)) invalid();
    if (!data.complete || data.status !== "ok") { if (data.cells.length || data.status === "ok") invalid(); return { data, points: [] }; }
    const points = [];
    let previous = rangeStart;
    for (const cell of data.cells) {
      const from = modelInstant(cell.from), to = modelInstant(cell.to), at = modelInstant(cell.evaluated_at);
      if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(at) || from !== previous || to <= from || to > rangeEnd || at < from || at >= to || Math.abs(at - (from + (to - from) / 2)) > 1 || !Object.hasOwn(modelClasses, cell.classification)) invalid();
      const values = [cell.presence_probability, cell.sensitivity_min, cell.sensitivity_max];
      if (cell.classification === "unknown") { if (values.some((value) => value !== null)) invalid(); }
      else {
        if (values.some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) || cell.sensitivity_min > cell.presence_probability || cell.presence_probability > cell.sensitivity_max) invalid();
        if (cell.classification === "estimated_present" && cell.sensitivity_min < 0.99 - 1e-12 || cell.classification === "estimated_absent" && cell.sensitivity_max > 0.01 + 1e-12) invalid();
      }
      if (cell.unknown_reason != null && (typeof cell.unknown_reason !== "string" || cell.unknown_reason.length > 100)) invalid();
      points.push({ cell, from, to, at });
      previous = to;
    }
    if (!data.cells.length || data.sensitivity_scenarios < 1 || previous !== rangeEnd || !Number.isFinite(data.cell_width_seconds) || data.cell_width_seconds <= 0) invalid();
    // Publish parsed times only after the entire response passes validation.
    return { data, points };
  }

  function modelPointText(channel, point) {
    const probability = point.presence_probability === null ? "No supported probability" : `P(present)=${point.presence_probability}; tested-assumption sensitivity ${point.sensitivity_min} to ${point.sensitivity_max} (not a confidence interval)`;
    return `${channel}: ${modelClasses[point.classification]} at evaluated point ${timelineText(point.evaluated_at)}; exact evaluation UTC ${point.evaluated_at}. ${probability}. Model-based, not empirically calibrated. Color represents this point only, not the whole display cell or broadcast.${point.unknown_reason ? " Reason: " + label(point.unknown_reason) + "." : ""}`;
  }

  function timelineDetails(summary, open, render) {
    const details = node("details", null, "timeline-details");
    details.append(node("summary", summary));
    function renderOpened() {
      if (details.open && details.children.length === 1) details.append(render());
    }
    details.open = open;
    renderOpened();
    details.addEventListener("toggle", renderOpened);
    return details;
  }

  function timelinePage(data, query, prefix) {
    const intervals = query.source === "community" ? [] : rows(data, "intervals");
    const communityReceipts = data.community_receipts || [];
    if (intervals.length > 100) throw new Error("The local app returned too much timeline evidence for one page.");
    const loadedStart = Date.parse(data.effective_range.from), loadedEnd = Date.parse(data.effective_range.to);
    const savedViewport = query.timelineViewport;
    const hasSavedViewport = savedViewport && savedViewport.from >= loadedStart && savedViewport.to <= loadedEnd && savedViewport.to > savedViewport.from;
    let start = hasSavedViewport ? savedViewport.from : loadedStart, end = hasSavedViewport ? savedViewport.to : loadedEnd;
    const result = node("div");
    if (end <= start) {
      const reason = data.broadcast
        ? "No overlapping timeline period is available for these bounds and broadcast metadata."
        : "No retained collection receipts are available within these bounds.";
      result.append(empty(reason + " Account presence remains unknown."));
      return result;
    }
    const legend = node("ul", null, "timeline-legend");
    const keys = [["positive", "Seen in chat (IRC)", "Stored first or last positive chat receipt in an IRC segment"], ["inferred", "Uncertain inference"], ["departure", "Chat departure", "Actual PART receipt. Departure time and subsequent absence are unverified."], ["unknown", "Unknown or not loaded"]].filter(([key]) => query.source !== "community" || key === "unknown");
    if (query.source !== "irc") keys.push(["community", "Community sample", "Individual Community receipt at its local receipt time. Server freshness is unknown."]);
    if (data.broadcast) keys.push(["window", "Broadcast metadata window", `${timelineText(data.broadcast.started_at)} — ${timelineText(data.broadcast.last_live_at)}`]);
    for (const [key, text, tip] of keys) {
      const item = node("li"); if (tip) item.title = tip;
      const swatch = node("span", null, "timeline-key " + key); swatch.setAttribute("aria-hidden", "true");
      item.append(swatch, node("span", text)); legend.append(item);
    }
    const explicitModelChannel = query.broadcast_id ? data.broadcast && data.broadcast.channel || query.channel : query.channel;
    function loadedChannels() {
      const names = new Set([...intervals, ...communityReceipts].map((item) => String(item.channel || "Unknown channel")));
      if (explicitModelChannel) names.add(explicitModelChannel);
      if (!names.size) names.add(data.channel || query.channel || "No recorded channel");
      return [...names].sort((a, b) => a.localeCompare(b));
    }
    let channelNames = loadedChannels();
    const modelRangeSupported = loadedEnd - loadedStart <= modelRangeLimit;
    const modelEligible = Boolean(query.account) && query.source !== "irc" && modelRangeSupported;
    const modelVisible = () => modelEligible && query.modelEnabled === true;
    let modelGeneration = 0, modelController = null, modelRunning = false, modelLayerDraw = null, modelPause = "";
    let modelStatus = null, modelRows = null, modelDisclosure = null, modelStatusIdentity = "";
    const modelFieldsByKey = new Map();
    const modelStatusRows = new Map();
    function modelCache() {
      const identity = JSON.stringify([query.account, query.channel || null, query.broadcast_id || null, query.from, query.to, modelFields.map(([key]) => query.modelParameters[key])]);
      if (!query.modelCache || query.modelCache.identity !== identity) query.modelCache = { identity, channels: [], results: new Map() };
      return query.modelCache;
    }
    function discoverModelChannels() {
      const cache = modelCache();
      for (const channel of explicitModelChannel ? [explicitModelChannel] : channelNames) if (/^[a-z0-9_]{1,25}$/.test(channel) && !cache.channels.includes(channel) && cache.channels.length < 8) cache.channels.push(channel);
      return cache;
    }
    function currentModel(generation) {
      return generation === modelGeneration && modelVisible() && !query.modelDirty && !document.hidden && !$(prefix + "-panel").hidden && !$("section-" + (prefix === "timeline" ? "history" : "broadcasts")).hidden && $(prefix + "-results").contains(result) && !$(prefix + "-results").classList.contains("stale");
    }
    function cancelModel(reason = "Estimate loading paused. Recalculate explicitly to continue.") {
      modelGeneration += 1;
      if (modelController) modelController.abort();
      modelController = null; modelRunning = false; modelPause = reason;
      updateModelStatus();
    }
    function updateModelStatus() {
      if (!modelStatus || !modelVisible()) return;
      const cache = discoverModelChannels();
      if (modelStatusIdentity !== cache.identity) { modelStatusRows.clear(); modelRows.replaceChildren(); modelStatusIdentity = cache.identity; }
      const visible = channelNames.filter((channel) => cache.channels.includes(channel));
      const omitted = channelNames.filter((channel) => /^[a-z0-9_]{1,25}$/.test(channel) && !cache.channels.includes(channel));
      modelDisclosure.hidden = query.modelDirty;
      modelStatus.textContent = query.modelDirty ? "Assumptions changed. Apply them before using model estimates; the model lane is unknown meanwhile." : modelRunning ? "Loading complete channel histories sequentially for model analysis… Raw receipt pages are not model inputs." : modelPause || "Model processing is separate from observed receipts. Complete means processing completed, not confidence or calibrated support.";
      if (!query.modelDirty) {
        const outcomes = new Map();
        for (const channel of visible) { const entry = cache.results.get(channel); if (entry) { const status = entry.error ? "unavailable" : entry.data.status; outcomes.set(status, (outcomes.get(status) || 0) + 1); } }
        for (const [status, total] of outcomes) modelStatus.textContent += ` ${count(total)} channel(s): ${status === "unavailable" ? "model unavailable; raw evidence remains usable" : modelStatuses[status]}.`;
      }
      if (omitted.length) modelStatus.textContent += ` ${count(omitted.length)} visible channel(s) omitted from this bounded eight-channel overview. Filter one channel to inspect it.`;
      if (!visible.length) modelStatus.textContent += " No usable channel identities are loaded. Choose an explicit channel; missing receipts do not establish absence.";
      for (const channel of visible) {
        const entry = cache.results.get(channel);
        let item = modelStatusRows.get(channel);
        if (!item) { item = node("div", null, "model-channel-status"); modelStatusRows.set(channel, item); modelRows.append(item); }
        if (entry && item.modelEntry === entry) continue;
        const detailsOpen = item.modelDetails && item.modelDetails.open;
        item.modelEntry = entry; item.replaceChildren();
        item.append(node("strong", channel + ": "));
        if (!entry) item.append(node("span", modelRunning ? "Waiting for complete model response; unknown" : "Not analyzed; unknown"));
        else if (entry.error) item.append(node("span", "Model unavailable: " + entry.error + " Raw evidence remains usable; model lane is unknown."));
        else {
          const model = entry.data;
          item.append(node("span", modelStatuses[model.status] + (model.complete ? " · processing complete" : " · processing incomplete") + (model.status !== "ok" ? " · no model probabilities drawn" : "")));
          const details = node("details"); details.open = detailsOpen === true; item.modelDetails = details; details.append(node("summary", "Processing details / model scope"));
          const list = node("dl");
          detail(list, "Model", model.model_version + " · uncalibrated historical smoother");
          detail(list, "Generated", timelineText(model.generated_at)); detail(list, "Inference cutoff", timelineText(model.as_of));
          detail(list, "Left-censored segments", "Each segment starts at its first eligible positive receipt, not a known arrival.");
          detail(list, "Observation context", timelineText(model.context_range.from) + " — " + timelineText(model.context_range.to));
          detail(list, "Sensitivity scenarios", `${model.sensitivity_scenarios} finite central/corner assumptions; not all possible settings`);
          for (const [key, title] of modelCounters) detail(list, title, count(model.sample_counts[key]));
          for (const [key, value] of Object.entries(model.excluded_reason_counts)) detail(list, "Excluded · " + label(key), count(value));
          details.append(list); item.append(details);
        }
      }
    }
    async function loadModels() {
      if (!modelVisible() || modelRunning) return;
      const generation = modelGeneration;
      if (!currentModel(generation)) { updateModelStatus(); return; }
      const cache = discoverModelChannels();
      modelRunning = true; modelPause = ""; updateModelStatus();
      if (activeTimelineCancel && activeTimelineCancel !== cancelPending) activeTimelineCancel();
      activeTimelineCancel = cancelPending;
      try {
        while (currentModel(generation)) {
          const channel = cache.channels.find((candidate) => channelNames.includes(candidate) && !cache.results.has(candidate));
          if (!channel) break;
          const controller = new AbortController(); modelController = controller;
          try {
            const response = await api(url("/api/community/presence", { account: query.account, channel: query.broadcast_id ? undefined : channel, broadcast_id: query.broadcast_id, from: query.from, to: query.to, ...query.modelParameters }), { signal: controller.signal });
            if (!currentModel(generation)) return;
            cache.results.set(channel, validateCommunityModel(response, query, channel, query.modelParameters));
          } catch (error) {
            if (!currentModel(generation)) return;
            cache.results.set(channel, { error: failure(error) });
          } finally { if (generation === modelGeneration) modelController = null; }
          updateModelStatus(); if (modelLayerDraw) modelLayerDraw();
        }
      } finally { if (generation === modelGeneration) { modelRunning = false; updateModelStatus(); } }
    }
    const modelSection = query.source !== "irc" ? node("details", null, "community-model-controls") : null;
    if (modelSection) {
      modelSection.id = prefix + "-model-enabled";
      modelSection.append(node("summary", "Community model estimates"));
      if (!modelEligible) {
        const reason = !query.account
          ? "Enter an exact account login to request Community model estimates."
          : "Community model estimates are available for queries of 31 days or less. Load a shorter range to calculate them.";
        modelSection.append(node("p", reason, "help"));
      }
      else {
        modelSection.open = modelVisible();
        if (modelSection.open) mountModelControls();
        modelSection.addEventListener("toggle", () => {
          if (modelSection.open === modelVisible()) return;
          query.modelEnabled = modelSection.open;
          if (modelSection.open) { mountModelControls(); modelPause = ""; }
          else cancelModel();
          renderViewport(); updateModelStatus();
          if (modelSection.open) loadModels();
        });
      }
    }
    function mountModelControls() {
      if (modelStatus) return;
      query.modelParameters = modelParameters(query.modelParameters);
      modelSection.append(node("p", "Model-based, not empirically calibrated. The 99% threshold is pointwise at each evaluated midpoint and must hold across all tested sensitivity scenarios. It is not certainty for a whole display cell, interval, path or broadcast. Modeled absence is conditional, never observed absence.", "model-disclaimer"));
      const assumptions = node("details"); assumptions.open = query.modelAssumptionsOpen === true;
      assumptions.append(node("summary", "Assumptions and model version · community_presence_v1"));
      assumptions.addEventListener("toggle", () => { query.modelAssumptionsOpen = assumptions.open; });
      const form = node("form", null, "model-assumptions-form"); form.setAttribute("aria-label", "Model assumptions");
      for (const [key, title, fallback, min, max, help] of modelFields) {
        const field = node("div", null, "field"); const label = node("label", title); const input = node("input");
        input.id = prefix + "-model-" + key; input.type = "number"; input.min = min; input.max = max; input.step = "any"; input.required = true;
        input.value = String(query.modelDraft && query.modelDraft[key] !== undefined ? query.modelDraft[key] : query.modelParameters[key] ?? fallback);
        label.htmlFor = input.id;
        const hint = node("p", `${help} Allowed ${min}–${max}; fractional values are accepted.`, "help"); hint.id = input.id + "-help"; input.setAttribute("aria-describedby", hint.id);
        input.addEventListener("input", () => { query.modelDraft = Object.fromEntries([...modelFieldsByKey].map(([name, control]) => [name, control.value])); query.modelDirty = true; cancelHover(); cancelModel("Assumptions changed."); apply.disabled = false; if (modelLayerDraw) modelLayerDraw(); });
        modelFieldsByKey.set(key, input); field.append(label, input, hint); form.append(field);
      }
      const apply = button("Apply assumptions", () => {}); apply.type = "submit"; apply.id = prefix + "-model-apply"; apply.disabled = !query.modelDirty;
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if ($(prefix + "-results").classList.contains("stale")) { modelStatus.textContent = "Search filters changed. Submit the search before recalculating."; return; }
        try { const parameters = modelParameters(Object.fromEntries([...modelFieldsByKey].map(([key, input]) => [key, input.value]))); cancelHover(); cancelModel(); query.modelParameters = parameters; query.modelDraft = { ...parameters }; query.modelDirty = false; apply.disabled = true; modelPause = ""; modelCache(); updateModelStatus(); if (modelLayerDraw) modelLayerDraw(); loadModels(); }
        catch (error) { modelStatus.textContent = failure(error); }
      });
      form.append(apply); assumptions.append(form, node("p", "These are declared assumptions, not learned rates. Actual detection, freshness, population coverage and calibration remain unknown. Historical smoothing uses observations through the inference cutoff, including later observations to estimate earlier points. The six-hour context is bounded; no temporal extrapolation is claimed. The displayed sensitivity range is not a confidence interval.", "help"));
      modelSection.append(assumptions);
      const retry = button("Recalculate model", () => { if ($(prefix + "-results").classList.contains("stale") || query.modelDirty) return; cancelHover(); cancelModel(); const cache = modelCache(); for (const channel of channelNames) cache.results.delete(channel); modelPause = ""; updateModelStatus(); if (modelLayerDraw) modelLayerDraw(); loadModels(); }); retry.id = prefix + "-model-recalculate";
      modelStatus = node("p", null, "model-status"); modelStatus.id = prefix + "-model-status"; modelStatus.setAttribute("role", "status"); modelStatus.setAttribute("aria-live", "polite");
      const modelLegend = node("ul", null, "timeline-legend model-legend");
      for (const [key, title] of Object.entries(modelClasses)) { const item = node("li"); const swatch = node("span", null, "timeline-key model-key " + key); swatch.setAttribute("aria-hidden", "true"); item.append(swatch, node("span", title)); modelLegend.append(item); }
      modelDisclosure = node("details", null, "model-processing-details"); modelDisclosure.append(node("summary", "Per-channel processing, exclusions and model scope")); modelRows = node("div"); modelDisclosure.append(modelRows);
      modelSection.append(retry, modelStatus, modelLegend, modelDisclosure);
    }
    const minimumSpan = Math.min(1000, loadedEnd - loadedStart);
    const toolbar = node("div", null, "timeline-toolbar");
    const controls = node("div", null, "timeline-zoom-controls");
    controls.setAttribute("role", "group"); controls.setAttribute("aria-label", "Timeline zoom");
    const canWiden = prefix === "timeline" && !query.timelineAllHistory;
    let widening = false;
    const zoomIn = button("+", () => resizeViewport((end - start) / 2), "secondary small timeline-zoom-step");
    const zoomOut = button("−", async () => {
      if (start !== loadedStart || end !== loadedEnd) { resizeViewport((end - start) * 2); return; }
      if (!canWiden || widening || $(prefix + "-results").classList.contains("stale")) return;
      const restoreFocus = document.activeElement === zoomOut;
      widening = true; zoomOut.disabled = true;
      try { await widenHistoryTimeline(query, loadedStart, loadedEnd, restoreFocus); }
      finally {
        widening = false; zoomOut.disabled = false;
        if (restoreFocus && !$(prefix + "-panel").hidden && $(prefix + "-results").contains(result) && !document.hidden && !$("section-history").hidden) zoomOut.focus({ preventScroll: true });
      }
    }, "secondary small timeline-zoom-step");
    const reset = button("Reset", () => setViewport(loadedStart, loadedEnd));
    zoomIn.title = "Zoom in"; zoomIn.setAttribute("aria-label", "Zoom in");
    zoomOut.setAttribute("aria-label", "Zoom out");
    reset.title = "Reset zoom"; reset.setAttribute("aria-label", "Reset zoom");
    controls.append(zoomOut, zoomIn, reset);
    const viewport = node("span", null, "timeline-viewport");
    viewport.id = prefix + "-viewport"; viewport.setAttribute("role", "status"); viewport.setAttribute("aria-live", "polite");
    toolbar.append(controls, viewport);
    const loadVisible = prefix === "timeline" ? button("Load visible range", () => loadVisibleHistoryRange(start, end)) : null;
    if (loadVisible) toolbar.append(loadVisible);
    const display = node("div");
    const exactEvidence = node("div");
    result.append(toolbar, display, legend);
    const receiptStatus = node("p", null, "table-note community-timeline-status");
    const moreReceipts = button("Load more Community ticks", loadMoreCommunity);
    let receiptLoading = false, receiptGeneration = 0;
    function updateReceiptStatus() {
      receiptStatus.textContent = data.community_error ? `Community timeline receipts unavailable: ${data.community_error} Community evidence is incomplete.` : data.community_next === null ? "" : "Additional Community receipts are available.";
      receiptStatus.hidden = data.community_next === null && !data.community_error;
      receiptStatus.className = data.community_error ? "timeline-warning community-timeline-status" : "table-note community-timeline-status";
      moreReceipts.hidden = data.community_next === null && !data.community_error;
      moreReceipts.disabled = receiptLoading;
      moreReceipts.textContent = data.community_error ? "Retry Community ticks" : "Load more Community ticks";
    }
    async function loadMoreCommunity() {
      if (receiptLoading || $(prefix + "-results").classList.contains("stale")) return;
      receiptLoading = true; const generation = ++receiptGeneration; updateReceiptStatus();
      try {
        const before = data.community_next;
        const page = await fetchCommunityReceipts({ ...query, limit: 100 }, before);
        if (generation !== receiptGeneration || !$(prefix + "-results").contains(result)) return;
        const known = new Set(communityReceipts.map((item) => item.member_id));
        for (const receipt of rows(page, "rows")) if (!known.has(receipt.member_id)) { communityReceipts.push(receipt); known.add(receipt.member_id); }
        const candidate = page.next_before_member_id;
        if (candidate != null && (!Number.isSafeInteger(candidate) || candidate <= 0 || candidate === before)) throw new Error("The local app returned an invalid Community receipt cursor.");
        data.community_next = candidate == null ? null : candidate;
        data.community_error = null;
        channelNames = loadedChannels();
        renderViewport(); updateModelStatus(); loadModels();
      } catch (error) { if (generation === receiptGeneration) data.community_error = failure(error); }
      finally { if (generation === receiptGeneration) { receiptLoading = false; updateReceiptStatus(); } }
    }
    const hover = node("p", null, "timeline-hover");
    hover.id = prefix + "-hover"; hover.tabIndex = 0;
    hover.setAttribute("role", "status"); hover.setAttribute("aria-live", "polite");
    hover.setAttribute("aria-label", "Stored broadcast metadata; scroll for full details");
    result.append(hover);
    if (query.source !== "community" && (data.has_more || query.timelineBefore != null)) result.append(node("p", "Partial evidence page. Additional IRC evidence is available on other pages.", "table-note timeline-evidence-note"));
    if (query.source !== "irc") { result.append(receiptStatus, moreReceipts); updateReceiptStatus(); }
    if (modelSection) result.append(modelSection);
    result.append(exactEvidence);
    const hoverPrompt = "Hover or focus a mark to see evidence and the stored broadcast title.";
    let hoverTimer = null, hoverController = null, hoverGeneration = 0, hoverKey = null, cancelDrag = null, hoverComplete = false;
    function cancelHover(keepResult = false) {
      hoverGeneration += 1; hoverKey = null;
      if (hoverTimer !== null) clearTimeout(hoverTimer);
      if (hoverController) hoverController.abort();
      hoverTimer = null; hoverController = null;
      if (!keepResult || !hoverComplete) { hover.textContent = hoverPrompt; hover.classList.remove("has-selection"); hover.scrollTop = 0; hoverComplete = false; }
    }
    function cancelPending() {
      cancelHover(); if (cancelDrag) cancelDrag();
      receiptGeneration += 1; receiptLoading = false;
      cancelModel();
      updateReceiptStatus();
      if (activeTimelineCancel === cancelPending) activeTimelineCancel = null;
    }
    result.cancelPending = cancelPending;
    function currentHover(generation) {
      return generation === hoverGeneration && !document.hidden && !$(prefix + "-panel").hidden && !$("section-" + (prefix === "timeline" ? "history" : "broadcasts")).hidden && $(prefix + "-results").contains(result) && !$(prefix + "-results").classList.contains("stale");
    }
    function scheduleHover(channel, at, evidence, modelPoint = false) {
      if (!Number.isFinite(at)) return;
      const selectedAt = modelPoint || new Date(Math.max(start, Math.min(end - 1, Math.floor(at)))).toISOString();
      const key = `${channel}:${selectedAt}:${evidence}`;
      if (key === hoverKey) return;
      if (activeTimelineCancel && activeTimelineCancel !== cancelPending) activeTimelineCancel();
      cancelHover(); activeTimelineCancel = cancelPending; hoverKey = key;
      const generation = hoverGeneration;
      hoverTimer = setTimeout(async () => {
        hoverTimer = null;
        if (!currentHover(generation)) { cancelHover(); return; }
        const selectedText = `${channel} · selected time: ${timelineText(selectedAt)}. ${evidence}. `;
        hover.classList.add("has-selection");
        hover.textContent = selectedText + "Loading stored broadcast metadata…";
        const controller = new AbortController(); hoverController = controller;
        try {
          const context = await api(url("/api/channels/" + encodeURIComponent(channel) + "/metadata/at", { at: selectedAt, broadcast_id: data.broadcast ? data.broadcast.id : query.broadcast_id }), { signal: controller.signal });
          if (!currentHover(generation)) return;
          const checkAt = context.check && context.check.checked_at;
          const title = context.title;
          if (["exact_check", "last_reported"].includes(context.basis) && title && typeof title.title === "string" && Number.isFinite(Date.parse(checkAt)) && Number.isFinite(Date.parse(title.seen_at))) {
            const reported = title.title === "" ? "Empty reported title" : title.title;
            hover.textContent = selectedText + `${context.basis === "exact_check" ? "Reported title" : "Last reported title"}: ${reported}. Metadata checked: ${timelineText(checkAt)}. Title first recorded: ${timelineText(title.seen_at)}. This metadata sample does not establish continuity or video viewing.`;
          } else {
            const reasons = { no_history: "No stored metadata history", metadata_unknown: "The stored metadata state is unknown", offline_report: "The stored check reported the channel offline", polling_gap: "The metadata polling gap leaves this time unknown", outside_broadcast_window: "The selected time is outside the recorded broadcast window", broadcast_mismatch: "The stored report does not match the selected broadcast", transition_ambiguous: "The broadcast transition is ambiguous", missing_title_history: "No historical title was stored for this time", inconsistent_history: "Stored metadata history is inconsistent" };
            hover.textContent = selectedText + `Unknown broadcast title — ${reasons[context.reason] || "No usable stored title metadata"}.` + (Number.isFinite(Date.parse(checkAt)) ? ` Metadata checked: ${timelineText(checkAt)}.` : "") + " Missing metadata does not establish absence or video viewing.";
          }
          hoverComplete = true;
        } catch (_) {
          if (currentHover(generation)) { hover.textContent = selectedText + "Unknown broadcast title — stored metadata could not be loaded. Chat evidence is unchanged."; hoverComplete = true; }
        } finally {
          if (generation === hoverGeneration) hoverController = null;
        }
      }, 180);
    }
    let previousScroll = { left: 0, top: 0 }, intervalDetails = null, receiptDetails = null;
    function setViewport(from, to) {
      start = Math.max(loadedStart, Math.round(from)); end = Math.min(loadedEnd, Math.round(to));
      query.timelineViewport = { from: start, to: end };
      renderViewport();
    }
    function resizeViewport(span) {
      const width = Math.max(minimumSpan, Math.min(loadedEnd - loadedStart, span));
      const from = Math.max(loadedStart, Math.min(loadedEnd - width, (start + end - width) / 2));
      setViewport(from, from + width);
    }
    function renderViewport() {
      cancelHover();
      if (cancelDrag) cancelDrag();
      const startDate = new Date(start), endDate = new Date(end);
      const zoomed = start !== loadedStart || end !== loadedEnd;
      viewport.textContent = timelineRangeLabel.formatRange(startDate, endDate);
      viewport.title = `Local time. ${startDate.toISOString()} inclusive to ${endDate.toISOString()} exclusive.`;
      viewport.setAttribute("aria-label", `Visible range in local time: ${timelineText(startDate.toISOString())} inclusive to ${timelineText(endDate.toISOString())} exclusive.`);
      zoomIn.disabled = end - start <= minimumSpan;
      zoomOut.disabled = widening || !zoomed && !canWiden;
      zoomOut.title = !zoomed && canWiden ? "Load a wider timeline range" : "Zoom out";
      reset.disabled = !zoomed;
      if (loadVisible) loadVisible.hidden = !zoomed;
      const priorScroll = display.children[0];
      if (priorScroll) previousScroll = { left: priorScroll.scrollLeft, top: priorScroll.scrollTop };
      display.replaceChildren();
      const showModel = modelVisible();
      const plotTop = 52, rawHeight = 26, modelGap = 5, modelHeight = 18, rowGap = 8;
      const rowHeight = rawHeight + (showModel ? modelGap + modelHeight : 0);
      const rowSpacing = rowHeight + rowGap;
      const plotBottom = plotTop + (channelNames.length - 1) * rowSpacing + rowHeight;
      const height = plotBottom + 12;
      const channelRows = new Map(channelNames.map((channel, index) => [channel, plotTop + index * rowSpacing]));
      const graphic = svgElement("svg", { id: prefix + "-chart", viewBox: `0 0 1000 ${height}`, width: 1000, height, role: "img", "aria-labelledby": prefix + "-chart-title " + prefix + "-chart-description" });
      graphic.append(svgElement("title", { id: prefix + "-chart-title" }, `Chat evidence for ${data.account || query.account || query.channel}, grouped by channel on a shared time axis`), svgElement("desc", { id: prefix + "-chart-description" }, `Visible range in local time ${timelineText(startDate.toISOString())} inclusive to ${timelineText(endDate.toISOString())} exclusive. ${query.source !== "irc" ? "Community ticks mark individual local receipts with unknown server freshness. " : ""}${showModel ? "Separate model lanes show uncalibrated midpoint evaluations. Use Left/Right and Home/End to inspect model points. " : ""}${query.source !== "community" ? "Dots show the first and last positive receipts in each IRC segment. Diamonds show PART receipts. Patterned spans show uncertain inferences. " : ""}Unmarked and unloaded evidence is unknown. Drag across the plot to zoom. Exact times and evidence basis follow in tables.`));
      const defs = svgElement("defs");
      const pattern = svgElement("pattern", { id: prefix + "-hatch", width: 7, height: 7, patternUnits: "userSpaceOnUse" });
      pattern.append(svgElement("path", { d: "M-2 2L2 -2M0 7L7 0M5 9L9 5", class: "timeline-hatch" })); defs.append(pattern); graphic.append(defs);
      if (showModel) for (const [classification, path] of [["estimated_present", "M0 2H8M0 6H8"], ["estimated_absent", "M0 0L8 8M8 0L0 8"], ["uncertain", "M1 1h2v2H1zM5 5h2v2H5z"], ["unknown", "M0 4H3M5 4H8"]]) {
        const hatch = svgElement("pattern", { id: prefix + "-model-" + classification, width: 8, height: 8, patternUnits: "userSpaceOnUse" });
        hatch.append(svgElement("rect", { width: 8, height: 8, class: "model-pattern-background " + classification }), svgElement("path", { d: path, class: "model-pattern " + classification })); defs.append(hatch);
      }
      const x = (at) => 180 + 790 * (at - start) / (end - start);
      const axisDate = startDate.getFullYear() === endDate.getFullYear() ? timelineDay : timelineYearDay;
      const axis = svgElement("g", { class: "timeline-pinned-axis", "pointer-events": "none", "aria-hidden": "true" });
      axis.append(svgElement("rect", { width: 1000, height: 40, fill: "var(--panel)" }));
      for (let tick = 0; tick <= 4; tick += 1) {
        const at = start + (end - start) * tick / 4;
        const position = x(at);
        const anchor = tick === 0 ? "start" : tick === 4 ? "end" : "middle";
        graphic.append(svgElement("line", { x1: position, y1: 42, x2: position, y2: plotBottom, class: "chart-axis" }));
        axis.append(svgElement("text", { x: position, y: 17, "text-anchor": anchor, class: "timeline-axis-label" }, axisDate.format(new Date(at))), svgElement("text", { x: position, y: 32, "text-anchor": anchor, class: "timeline-axis-label" }, timelineTime.format(new Date(at))));
      }
      for (const [channel, y] of channelRows) {
        const channelLabel = channel.length > 16 ? channel.slice(0, 15) + "…" : channel;
        const channelAttributes = { x: 12, y: y + 17, class: "timeline-channel" };
        // Leave a 12px gutter before the plot, even for wide valid login glyphs.
        if (channel.length > 12) { channelAttributes.textLength = 156; channelAttributes.lengthAdjust = "spacingAndGlyphs"; }
        const channelText = svgElement("text", channelAttributes, channelLabel);
        channelText.append(svgElement("title", {}, channel));
        graphic.append(channelText, svgElement("rect", { x: 180, y, width: 790, height: rawHeight, class: "timeline-unknown" }));
        if (data.broadcast) graphic.append(svgElement("rect", { x: 180, y: y - 2, width: 790, height: rawHeight + 4, class: "timeline-window" }));
      }
      for (const item of intervals) {
        const y = channelRows.get(String(item.channel || "Unknown channel")) + rawHeight / 2;
        const inferenceFrom = Date.parse(item.inference_from), inferenceTo = Date.parse(item.inference_to);
        if (item.kind === "visit" && item.supported_visit === true && !item.out_of_order && Number.isFinite(inferenceFrom) && Number.isFinite(inferenceTo)) {
          const left = Math.max(start, inferenceFrom), right = Math.min(end, inferenceTo);
          if (right > left) {
            const geometry = { x: x(left), y: y - 7, width: x(right) - x(left), height: 14 };
            const span = svgElement("rect", { ...geometry, class: "timeline-inference" });
            span.append(svgElement("title", {}, `${item.channel}: uncertain inference ${timelineText(new Date(left).toISOString())} — ${timelineText(new Date(right).toISOString())}; ${label(item.inference_end_basis)}. Continuous presence is unknown.`));
            bindHover(span, item.channel, null, "Uncertain chat inference; continuous presence is unknown", left + Math.floor((right - left) / 2));
            graphic.append(span, svgElement("rect", { ...geometry, fill: `url(#${prefix}-hatch)`, "aria-hidden": "true", "pointer-events": "none" }));
          }
        }
        const seen = new Set();
        for (const marker of Array.isArray(item.markers) ? item.markers.slice(0, 3) : []) {
          const at = Date.parse(marker.at);
          if (!Number.isFinite(at) || at < start || at >= end || !["first_positive", "last_positive", "part"].includes(marker.kind) || seen.has(`${marker.kind}:${at}`)) continue;
          seen.add(`${marker.kind}:${at}`);
          const position = x(at);
          const shape = marker.kind === "part" ? svgElement("polygon", { points: `${position},${y - 6} ${position + 6},${y} ${position},${y + 6} ${position - 6},${y}`, class: "timeline-departure" }) : svgElement("circle", { cx: position, cy: y, r: 4.5, class: "positive-point" });
          shape.append(svgElement("title", {}, `${item.channel}: ${label(marker.kind)} received ${timelineText(marker.at)}; ${label(marker.basis)}. Stored event ${marker.observation_id}.`));
          if (marker.kind !== "part") bindHover(shape, item.channel, at, "Actual positive chat receipt", at);
          graphic.append(shape);
        }
      }
      for (const receipt of communityReceipts) {
        const at = Date.parse(receipt.received_at_utc);
        if (!Number.isFinite(at) || at < start || at >= end) continue;
        const y = channelRows.get(String(receipt.channel || "Unknown channel"));
        const tick = svgElement("rect", { x: x(at) - 1.8, y: y + 3, width: 3.6, height: rawHeight - 6, class: "timeline-community" });
        tick.append(svgElement("title", {}, communityReceiptText(receipt)));
        bindHover(tick, receipt.channel, at, communityReceiptText(receipt), at);
        graphic.append(tick);
      }
      const modelLayer = showModel ? svgElement("g", { class: "timeline-model-layer" }) : null;
      const modelGroups = new Map();
      if (showModel) for (const channel of channelNames) {
        const group = svgElement("g", { "data-channel": channel }); modelGroups.set(channel, group); modelLayer.append(group);
      }
      if (modelLayer) graphic.append(modelLayer);
      modelLayerDraw = showModel ? () => {
        const cache = discoverModelChannels();
        for (const [channel, group] of modelGroups) {
          const entry = query.modelDirty ? null : cache.results.get(channel);
          if (group.modelDrawn && group.modelEntry === entry && group.modelDirty === query.modelDirty) continue;
          group.modelDrawn = true; group.modelEntry = entry; group.modelDirty = query.modelDirty;
          const y = channelRows.get(channel) + rawHeight + modelGap;
          group.replaceChildren(svgElement("text", { x: 12, y: y + 13, class: "timeline-model-caption" }, "Model points"), svgElement("rect", { x: 180, y, width: 790, height: modelHeight, class: "timeline-model-unknown", "aria-hidden": "true" }), svgElement("rect", { x: 180, y, width: 790, height: modelHeight, fill: `url(#${prefix}-model-unknown)`, "aria-hidden": "true", "pointer-events": "none" }));
          const model = entry && entry.data;
          if (!model || !model.complete || model.status !== "ok") continue;
          const points = [];
          const paths = new Map();
          for (const point of entry.points) {
            const left = Math.max(start, point.from), right = Math.min(end, point.to);
            if (right <= left) continue;
            points.push(point);
            const classification = point.cell.classification;
            if (!paths.has(classification)) paths.set(classification, []);
            // Separate closed subpaths retain every cell edge, including unknown gaps.
            const leftX = x(left), rightX = x(right);
            paths.get(classification).push(`M${leftX},${y}H${rightX}V${y + modelHeight}H${leftX}Z`);
          }
          for (const [classification, subpaths] of paths) group.append(svgElement("path", { d: subpaths.join(""), fill: `url(#${prefix}-model-${classification})`, class: "timeline-model-cell " + classification, "aria-hidden": "true", "pointer-events": "none" }));
          if (!points.length) continue;
          let selected = 0;
          const cursor = svgElement("line", { y1: y + 3, y2: y + modelHeight - 3, class: "timeline-model-midpoint", "pointer-events": "none", "aria-hidden": "true", visibility: "hidden" });
          const inspector = svgElement("rect", { x: 180, y, width: 790, height: modelHeight, class: "timeline-model-inspector", tabindex: 0, "aria-describedby": hover.id });
          function inspectPoint(index, lookup = true) {
            selected = Math.max(0, Math.min(points.length - 1, index));
            const { cell, at } = points[selected], evidence = modelPointText(channel, cell);
            inspector.setAttribute("aria-label", evidence + " Use Left/Right or Home/End to inspect other model points in this channel.");
            inspector.replaceChildren(svgElement("title", {}, evidence));
            cursor.setAttribute("x1", x(at)); cursor.setAttribute("x2", x(at)); cursor.setAttribute("visibility", at >= start && at < end ? "visible" : "hidden");
            if (lookup) scheduleHover(channel, at, evidence, cell.evaluated_at);
          }
          function inspectPointer(event) {
            if (drag || event.pointerType === "touch") return;
            const position = plotPosition(event); if (!position) return;
            const at = start + (end - start) * (Math.max(180, Math.min(970, position.x)) - 180) / 790;
            let low = 0, high = points.length - 1;
            while (low < high) { const middle = Math.floor((low + high) / 2); if (at < points[middle].to) high = middle; else low = middle + 1; }
            inspectPoint(low);
          }
          inspector.addEventListener("pointerenter", inspectPointer); inspector.addEventListener("pointermove", inspectPointer);
          inspector.addEventListener("pointerleave", () => cancelHover(true)); inspector.addEventListener("blur", () => cancelHover(true));
          inspector.addEventListener("focus", () => { if (!drag) inspectPoint(selected); });
          inspector.addEventListener("keydown", (event) => {
            if (event.key === "Escape") { cancelHover(); return; }
            const index = event.key === "ArrowLeft" ? selected - 1 : event.key === "ArrowRight" ? selected + 1 : event.key === "Home" ? 0 : event.key === "End" ? points.length - 1 : null;
            if (index === null) return;
            event.preventDefault(); inspectPoint(index);
          });
          inspectPoint(0, false);
          group.append(cursor, inspector);
        }
      } : null;
      if (modelLayerDraw) modelLayerDraw();
      const scroll = node("div", null, "timeline-scroll");
      scroll.tabIndex = 0; scroll.setAttribute("role", "region"); scroll.setAttribute("aria-label", "Scrollable chat evidence timeline"); scroll.append(graphic); display.append(scroll);
      scroll.scrollLeft = previousScroll.left; scroll.scrollTop = previousScroll.top;
      function pinAxis() {
        const verticalScale = graphic.getScreenCTM()?.d;
        if (verticalScale > 0) axis.setAttribute("transform", `translate(0 ${scroll.scrollTop / verticalScale || 0})`);
      }
      scroll.addEventListener("scroll", pinAxis, { passive: true });
      pinAxis();
      if (!intervals.length && !communityReceipts.length) display.append(node("p", "No matching raw evidence. The entire visible period remains unknown.", "table-note"));
      exactEvidence.replaceChildren();
      if (query.source !== "community") {
        intervalDetails = timelineDetails(`IRC evidence (${count(intervals.length)} segments)`, intervalDetails?.open === true, () => table(["Channel / session", "Evidence quality", "Actual positive endpoint receipts", "Uncertain inference shown", "Actual PART receipts / boundary"], intervals, (item) => {
          const row = node("tr");
          const identity = node("div", item.channel); identity.append(node("span", `Session ${item.session_id} · ${item.kind === "departure" ? "PART only" : "Segment " + item.id}`, "secondary-line"));
          const quality = node("div", item.kind === "departure" ? "Departure receipt only" : item.supported_visit && !item.out_of_order ? "Supported segment · continuity uncertain" : "Ambiguous observation only · no inference");
          quality.append(node("span", `Start: ${label(item.start_basis)}. End: ${label(item.end_basis)}${item.end_reason ? " (" + label(item.end_reason) + ")" : ""}.`, "secondary-line"));
          if (item.out_of_order) quality.append(node("span", "Out-of-order evidence; no inference drawn.", "secondary-line"));
          if (item.session_end_uncertain) quality.append(node("span", "Collection session end is uncertain.", "secondary-line"));
          const endpoints = node("div");
          if (item.first_observed_at) { endpoints.append(node("span", "First endpoint: "), exactTime(item.first_observed_at)); }
          if (item.last_observed_at && item.last_observed_at !== item.first_observed_at) endpoints.append(node("span", "Last endpoint: ", "secondary-line"), exactTime(item.last_observed_at));
          if (!item.first_observed_at) endpoints.append(node("span", "No positive receipt endpoint"));
          endpoints.append(node("span", "Only actual markers inside the visible period are drawn; endpoints can be outside it.", "secondary-line"));
          const inference = node("div");
          const left = Math.max(start, Date.parse(item.inference_from)), right = Math.min(end, Date.parse(item.inference_to));
          if (item.kind === "visit" && item.supported_visit === true && !item.out_of_order && Number.isFinite(left) && Number.isFinite(right) && right > left) inference.append(exactTime(new Date(left).toISOString()), node("span", "Until (exclusive): ", "secondary-line"), exactTime(new Date(right).toISOString()), node("span", `Basis: earlier positive receipt; end: ${label(item.inference_end_basis)}. Patterned interval is uncertain.`, "secondary-line"));
          else inference.append(node("span", "None · unknown between receipts"));
          const boundary = node("div");
          const parts = (Array.isArray(item.markers) ? item.markers : []).filter((marker) => marker.kind === "part");
          for (const part of parts) boundary.append(node("span", "PART received: "), exactTime(part.at), node("span", `Basis: ${label(part.basis)}; event ${part.observation_id}. Departure time is unverified.`, "secondary-line"));
          if (item.boundary_at) boundary.append(node("span", `Boundary (${label(item.boundary_basis)}): `, "secondary-line"), exactTime(item.boundary_at));
          if (!parts.length && !item.boundary_at) boundary.append(node("span", "No recorded boundary"));
          row.append(cell(identity), cell(quality), cell(endpoints), cell(inference), cell(boundary)); return row;
        }, "Timeline evidence · exact local receipt times and UTC · IRC observations only · unknown is not absence"));
        exactEvidence.append(intervalDetails);
      }
      if (communityReceipts.length) {
        receiptDetails = timelineDetails(`Community evidence (${count(communityReceipts.length)} receipts)`, receiptDetails?.open === true, () => communityReceiptTable({ rows: communityReceipts }));
        exactEvidence.append(receiptDetails);
      }
      const selection = svgElement("rect", { x: 180, y: plotTop, width: 0, height: plotBottom - plotTop, class: "timeline-selection", visibility: "hidden", "aria-hidden": "true" });
      graphic.append(selection, axis);
      let drag = null;
      function plotPosition(event) {
        if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return null;
        try {
          const matrix = graphic.getScreenCTM();
          if (!matrix) return null;
          const point = graphic.createSVGPoint(); point.x = event.clientX; point.y = event.clientY;
          const local = point.matrixTransform(matrix.inverse());
          return Number.isFinite(local.x) && Number.isFinite(local.y) ? local : null;
        } catch (_) { return null; }
      }
      function bindHover(shape, channel, exactAt, evidence, focusAt, modelPoint = false) {
        shape.setAttribute("tabindex", "0"); shape.setAttribute("aria-describedby", hover.id);
        shape.setAttribute("aria-label", `${channel}: ${evidence}. Focus inspects metadata at ${timelineText(new Date(focusAt).toISOString())}.`);
        function inspect(event) {
          if (drag || event.pointerType === "touch") return;
          const position = exactAt === null ? plotPosition(event) : null;
          if (exactAt !== null || position) scheduleHover(channel, exactAt === null ? start + (end - start) * (position.x - 180) / 790 : exactAt, evidence, modelPoint);
        }
        shape.addEventListener("pointerenter", inspect); shape.addEventListener("pointermove", inspect);
        shape.addEventListener("pointerleave", () => cancelHover(true));
        shape.addEventListener("focus", () => { if (!drag) scheduleHover(channel, focusAt, evidence, modelPoint); });
        shape.addEventListener("blur", () => cancelHover(true));
        shape.addEventListener("keydown", (event) => { if (event.key === "Escape") cancelHover(); });
      }
      function finishDrag() {
        const pointerId = drag && drag.pointerId; drag = null;
        selection.setAttribute("visibility", "hidden");
        if (pointerId !== null && pointerId !== undefined && graphic.hasPointerCapture(pointerId)) graphic.releasePointerCapture(pointerId);
      }
      cancelDrag = finishDrag;
      graphic.addEventListener("pointerdown", (event) => {
        if (drag || event.pointerType !== "mouse" || event.button !== 0 || event.isPrimary === false) return;
        const position = plotPosition(event);
        if (!position || position.x < 180 || position.x > 970 || position.y < plotTop || position.y > plotBottom) return;
        if (activeTimelineCancel && activeTimelineCancel !== cancelPending) activeTimelineCancel();
        cancelHover();
        try { graphic.setPointerCapture(event.pointerId); } catch (_) { return; }
        drag = { pointerId: event.pointerId, x: position.x, clientX: event.clientX };
        activeTimelineCancel = cancelPending;
        selection.setAttribute("x", position.x); selection.setAttribute("width", 0); selection.setAttribute("visibility", "visible");
        event.preventDefault();
      });
      graphic.addEventListener("pointermove", (event) => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        const position = plotPosition(event); if (!position) { finishDrag(); return; }
        const last = Math.max(180, Math.min(970, position.x));
        selection.setAttribute("x", Math.min(drag.x, last)); selection.setAttribute("width", Math.abs(last - drag.x));
      });
      graphic.addEventListener("pointerup", (event) => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        const position = plotPosition(event), first = drag.x, distance = Math.abs(event.clientX - drag.clientX);
        finishDrag();
        if (!position || distance < 6) return;
        const last = Math.max(180, Math.min(970, position.x));
        const from = start + (end - start) * (Math.min(first, last) - 180) / 790;
        const to = start + (end - start) * (Math.max(first, last) - 180) / 790;
        if (to - from >= minimumSpan) setViewport(from, to);
      });
      graphic.addEventListener("pointercancel", (event) => { cancelHover(); if (drag && event.pointerId === drag.pointerId) finishDrag(); });
      graphic.addEventListener("lostpointercapture", (event) => { if (drag && event.pointerId === drag.pointerId) finishDrag(); });
      graphic.addEventListener("pointerleave", () => { cancelHover(true); if (drag && !graphic.hasPointerCapture(drag.pointerId)) finishDrag(); });
    }
    renderViewport();
    updateModelStatus();
    result.afterAttach = () => {
      if (query.focusTimelineZoomOut) {
        delete query.focusTimelineZoomOut;
        if (zoomOut.disabled) viewport.tabIndex = -1;
        if (!document.hidden && !$("section-history").hidden && !$(prefix + "-panel").hidden && !$(prefix + "-results").classList.contains("stale")) (zoomOut.disabled ? viewport : zoomOut).focus({ preventScroll: true });
      }
      loadModels();
    };
    return result;
  }

  let historyTimelineDates = null;
  const timelineView = pagedView("timeline", fetchTimeline, (data, query) => {
    const page = timelinePage(data, query, "timeline");
    const previousDates = historyTimelineDates || searchQuery;
    const untouchedCustomDates = timelineRange.value === "custom" && previousDates
      && timelineDateMatches("timeline-custom-from", previousDates.from)
      && timelineDateMatches("timeline-custom-to", previousDates.to);
    const zoomSelection = query.timelineZoomSelection;
    delete query.timelineZoomSelection;
    if (zoomSelection && timelineRange.value === zoomSelection.previous
        && (timelineRange.value !== "custom" || untouchedCustomDates)) {
      timelineRange.value = zoomSelection.current;
      $("timeline-custom-dates").hidden = zoomSelection.current !== "custom";
      if (zoomSelection.current === "custom") showTimelineCustomDates(data.effective_range);
    } else if (untouchedCustomDates) {
      showTimelineCustomDates(data.effective_range);
    }
    historyTimelineDates = data.effective_range;
    return page;
  });
  const broadcastTimelineView = pagedView("broadcast-timeline", fetchTimeline, (data, query) => timelinePage(data, query, "broadcast-timeline"));
  const timelineRange = $("timeline-range");
  const timelineRangeControls = $("timeline-range-controls");

  function timelineDateValue(utc) {
    return utc ? new Date(utc).toISOString().slice(0, -1) : "";
  }

  function timelineDateMatches(id, utc) {
    const value = $(id).value;
    return utc ? Date.parse(value + "Z") === Date.parse(utc) : !value;
  }

  function showTimelineCustomDates({ from, to }) {
    $("timeline-custom-from").value = timelineDateValue(from);
    $("timeline-custom-to").value = timelineDateValue(to);
    $("timeline-custom-dates").hidden = false;
  }

  function loadVisibleHistoryRange(start, end) {
    if (timelineRangeControls.disabled || $("timeline-results").classList.contains("stale")) return;
    const dates = { from: new Date(start).toISOString(), to: new Date(end).toISOString() };
    timelineRange.value = "custom";
    showTimelineCustomDates(dates);
    $("timeline-custom-from").focus({ preventScroll: true });
    message("timeline-range-message", "");
    return timelineView.reset({ ...searchQuery, ...dates });
  }

  function widenHistoryTimeline(query, start, end, restoreFocus) {
    if (timelineRangeControls.disabled) return;
    const span = Math.max(timelinePresets[0] * millisecondsPerDay, 2 * (end - start));
    const days = span / millisecondsPerDay;
    const allHistory = days > timelinePresets.at(-1);
    const current = allHistory ? "all" : timelinePresets.includes(days) ? String(days) : "custom";
    const dates = allHistory ? { from: "", range: "all", timelineMinimumFrom: query.from }
      : { from: new Date(end - span).toISOString() };
    message("timeline-range-message", "");
    return timelineView.replace({
      ...searchQuery, ...dates, to: query.to, timelineZoomSelection: { previous: timelineRange.value, current },
      focusTimelineZoomOut: restoreFocus, modelEnabled: query.modelEnabled, modelParameters: query.modelParameters,
      modelDraft: query.modelDraft, modelDirty: query.modelDirty, modelAssumptionsOpen: query.modelAssumptionsOpen,
    });
  }

  timelineRange.addEventListener("change", () => {
    if (timelineRangeControls.disabled) return;
    const selected = timelineRange.value;
    message("timeline-range-message", "");
    if (selected === "custom") {
      showTimelineCustomDates(historyTimelineDates || searchQuery);
      return;
    }
    $("timeline-custom-dates").hidden = true;
    if (selected === "all") return timelineView.reset({ ...searchQuery, range: "all", from: "" });
    if (!selected) return timelineView.reset(searchQuery);
    const to = searchQuery.to || new Date().toISOString();
    const from = new Date(Date.parse(to) - Number(selected) * millisecondsPerDay).toISOString();
    return timelineView.reset({ ...searchQuery, from, to });
  });

  $("timeline-range-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (timelineRangeControls.disabled || timelineRange.value !== "custom") return;
    try {
      const from = dateInput("timeline-custom-from", { required: true, utc: true });
      const to = dateInput("timeline-custom-to", { required: true, utc: true });
      if (Date.parse(to) <= Date.parse(from)) throw new Error("The end time must be later than the start time.");
      message("timeline-range-message", "");
      return timelineView.reset({ ...searchQuery, from, to });
    } catch (error) { message("timeline-range-message", failure(error), "error"); }
  });

  function timelinePrompt(view, prefix, text) {
    view.clear();
    $(prefix + "-results").replaceChildren(empty(text));
  }

  function evidenceTimeline(item, start, end) {
    const graphic = svgElement("svg", { viewBox: "0 0 260 30", width: "260", height: "30", "aria-hidden": "true", class: "evidence-timeline" });
    const position = (value) => 10 + 240 * Math.max(0, Math.min(1, (Date.parse(value) - start) / Math.max(1, end - start)));
    const first = position(item.first_observed_at);
    const last = position(item.last_observed_at);
    if (item.supported_visit !== false && !item.out_of_order) graphic.append(svgElement("line", { x1: first, y1: 15, x2: last, y2: 15, class: "evidence-span" }));
    graphic.append(svgElement("circle", { cx: first, cy: 15, r: 4, class: "positive-point" }), svgElement("circle", { cx: last, cy: 15, r: 4, class: "positive-point" }));
    return graphic;
  }

  function visitTable(data) {
    const visits = rows(data, "visits");
    const wrapper = node("div");
    wrapper.append(node("p", data.explanation || "Positive receipts support these separate chat visits. Their boundaries are uncertain; collection gaps end inference. No viewing duration is established.", "table-note"), node("p", "Visits overlap the selected time bounds or broadcast window. Full first/last positive receipt bounds are shown and can extend beyond that window.", "table-note"));
    if (!visits.length) { wrapper.append(empty("No supported visits match this range. Missing evidence does not prove absence.")); return wrapper; }
    const times = visits.flatMap((item) => [Date.parse(item.first_observed_at), Date.parse(item.last_observed_at)]).filter(Number.isFinite);
    const start = Math.min(...times), end = Math.max(...times);
    const supportedCount = visits.filter((item) => item.supported_visit !== false).length;
    wrapper.append(table(["Account / channel", "First positive receipt", "Last positive receipt", "Evidence span", "Boundary / quality"], visits, (item) => {
      const row = node("tr");
      const identity = node("div");
      identity.append(historyLink(item.account, item.account, item.channel), node("span", item.channel, "secondary-line"), node("span", `Session ${item.session_id}`, "secondary-line"));
      identity.append(badge(item.supported_visit === false ? "Observation only — ambiguous" : "Supported visit — uncertain", item.supported_visit === false ? "warning" : "neutral"));
      const span = node("div");
      if (Number.isFinite(start) && Number.isFinite(end)) span.append(evidenceTimeline(item, start, end));
      span.append(node("span", `${count(item.positive_observation_count)} positive receipts · uncertain continuity`, "secondary-line"));
      const boundaries = node("div");
      boundaries.append(badge("Uncertain boundaries", "warning"), node("span", `Start evidence: ${label(item.start_basis)}. End: ${label(item.end_basis)}${item.end_reason ? " (" + label(item.end_reason) + ")" : ""}.`, "secondary-line"));
      if (item.supported_visit === false) boundaries.append(node("span", "Ambiguous receipt segment; no supported visit or continuity inference is established.", "secondary-line"));
      if (item.end_observed_at) { const part = node("span", "PART received: ", "secondary-line"); part.append(timestamp(item.end_observed_at)); boundaries.append(part); }
      if (item.duplicate_or_repeated) boundaries.append(node("span", "Repeated positive observations were combined.", "secondary-line"));
      if (item.out_of_order) boundaries.append(node("span", "Out-of-order evidence limits inference.", "secondary-line"));
      row.append(cell(identity), cell(timestamp(item.first_observed_at), "time"), cell(timestamp(item.last_observed_at), "time"), cell(span), cell(boundaries));
      return row;
    }, `${count(supportedCount)} separate supported visits · ${count(visits.length - supportedCount)} ambiguous observation segments · dots are first/last positive receipts on a shared page time scale · dotted spans are not measured attendance`));
    return wrapper;
  }

  const visitsView = pagedView("visits", (query, before) => api(url("/api/history", { ...query, before })), visitTable);
  const broadcastVisitsView = pagedView("broadcast-visits", (query, before) => api(url("/api/history", { ...query, before })), visitTable);
  const presenceView = pagedView("presence", (query, offset) => api(url("/api/presence", { ...query, offset })), (data) => {
    const accounts = rows(data, "accounts");
    const result = node("div");
    result.append(node("p", data.explanation || "Observed: a positive receipt at the selected instant. Inferred: earlier positive evidence in an unclosed supported visit. Unknown coverage cannot establish absence.", "table-note"));
    if (!accounts.length) { result.append(empty("Unknown — no account evidence supports presence at this instant. This does not mean the channel was empty.")); return result; }
    result.append(table(["Account", "Evidence at selected instant", "Supporting receipt", "Interpretation"], accounts, (item) => {
      const row = node("tr");
      const state = ["observed", "inferred"].includes(item.state) ? item.state : "unknown";
      row.append(cell(historyLink(item.account, item.account, searchQuery.channel)), cell(badge(label(state), state === "observed" ? "good" : state === "inferred" ? "warning" : "neutral")), cell(timestamp(item.observed_at), "time"), cell(item.explanation || "Chat evidence only; viewing and continuous membership remain unknown."));
      return row;
    }, "Point-in-time chat evidence · presence is uncertain · unknown is not absence"));
    return result;
  }, true);

  function metadataChart(observations) {
    const samples = observations.filter((item) => item.state === "live" && Number.isFinite(item.viewer_count) && item.viewer_count >= 0 && Number.isFinite(Date.parse(item.checked_at)));
    if (!samples.length) return null;
    const start = Math.min(...samples.map((item) => Date.parse(item.checked_at)));
    const end = Math.max(...samples.map((item) => Date.parse(item.checked_at)));
    const maximum = Math.max(1, ...samples.map((item) => item.viewer_count));
    const figure = node("figure", null, "metadata-chart");
    const graphic = svgElement("svg", { viewBox: "0 0 720 180", role: "img", "aria-label": `Reported live viewer-count samples, from zero to ${count(maximum)}. Exact samples are in the following table. Unconnected points do not imply continuity.` });
    graphic.append(svgElement("line", { x1: 45, y1: 140, x2: 700, y2: 140, class: "chart-axis" }), svgElement("text", { x: 8, y: 22, class: "chart-label" }, count(maximum)), svgElement("text", { x: 22, y: 145, class: "chart-label" }, "0"));
    for (const sample of samples) {
      const dot = svgElement("circle", { cx: 50 + 640 * (Date.parse(sample.checked_at) - start) / Math.max(1, end - start), cy: 140 - 120 * sample.viewer_count / maximum, r: 4, class: "positive-point" });
      dot.append(svgElement("title", {}, `${timestamp(sample.checked_at).textContent}: ${count(sample.viewer_count)} reported viewers`));
      graphic.append(dot);
    }
    graphic.append(svgElement("text", { x: 45, y: 170, class: "chart-label" }, clock.format(new Date(start))));
    if (end !== start) graphic.append(svgElement("text", { x: 700, y: 170, "text-anchor": "end", class: "chart-label" }, clock.format(new Date(end))));
    figure.append(graphic, node("figcaption", "Reported live viewer-count samples on this page. Points are not connected across gaps; exact times and values follow.", "table-note"));
    return figure;
  }

  const metadataHistoryView = pagedView("metadata-history", (query, before) => api(url("/api/channels/" + encodeURIComponent(query.channel) + "/metadata/history", { from: query.from, to: query.to, limit: query.limit, before })), (data) => {
    const observations = rows(data, "observations");
    if (!observations.length) return empty("No metadata reports match this range. Titles, categories, and viewer counts remain unknown.");
    const result = node("div");
    const chart = metadataChart(observations);
    if (chart) result.append(chart);
    result.append(table(["Checked locally", "Reported state", "Title", "Category", "Reported viewers"], observations, (item) => {
      const row = node("tr");
      row.append(cell(timestamp(item.checked_at), "time"), cell(badge(label(item.state))), cell(item.title || "Not reported"), cell(item.game_name || "Not reported"), cell(item.state === "live" ? count(item.viewer_count) : "Not reported", "number"));
      return row;
    }, "Stored metadata samples · no interpolation across checks · newest checks first"));
    return result;
  });

  // Keep the submitted query and its pages intact while switching views.
  function resultViews(prefix, names) {
    let loaders = {};
    let dirty = false;
    function select(name) {
      if (dirty || !loaders[name]) return;
      const chart = prefix === "history" ? "timeline" : "broadcast-timeline";
      if (chart !== name && !$(chart + "-panel").hidden && activeTimelineCancel) activeTimelineCancel();
      for (const key of names) {
        $(key + "-panel").hidden = key !== name;
        $(prefix + "-show-" + key).setAttribute("aria-pressed", String(key === name));
      }
      const load = loaders[name];
      loaders[name] = () => {};
      load();
    }
    for (const key of names) $(prefix + "-show-" + key).addEventListener("click", () => select(key));
    return {
      reset(views, selected) {
        dirty = false;
        loaders = views;
        $(prefix + "-views").hidden = names.filter(key => views[key]).length < 2;
        for (const key of names) {
          const control = $(prefix + "-show-" + key);
          control.hidden = !views[key];
          control.disabled = false;
        }
        select(selected);
      },
      markStale() {
        dirty = true;
        for (const key of names) $(prefix + "-show-" + key).disabled = true;
      },
    };
  }

  const historyViews = resultViews("history", ["timeline", "relationships", "community", "visits", "events", "context"]);
  const broadcastViews = resultViews("broadcast", ["broadcast-timeline", "broadcast-accounts", "broadcast-community", "broadcast-visits", "broadcast-events"]);

  function setFilters(prefix, expanded) {
    $(prefix + "-filters").hidden = !expanded;
    $(prefix + "-filters-button").setAttribute("aria-expanded", String(expanded));
    const active = $(prefix + "-from").value || $(prefix + "-to").value ||
      evidenceSource(prefix + "-source") !== "all" || (prefix === "search" && $("search-limit").value !== "50");
    $(prefix + "-filter-label").textContent = active ? "Filters •" : "Filters";
  }

  for (const prefix of ["search", "broadcasts"]) {
    $(prefix + "-filters-button").addEventListener("click", () => setFilters(prefix, $(prefix + "-filters").hidden));
    $(prefix + "-clear").addEventListener("click", () => {
      $(prefix + "-from").value = "";
      $(prefix + "-to").value = "";
      $(prefix + "-source").value = "all";
      if (prefix === "search") { $("search-limit").value = "50"; markHistoryFiltersStale(); }
      else markBroadcastFiltersStale();
      setFilters(prefix, true);
    });
  }

  function lazyChannelSection(id, view) {
    const fold = $(id);
    let pending = null;
    fold.addEventListener("toggle", () => {
      if (!fold.open || !pending || $("history-broadcasts").disabled) return;
      view.reset(pending);
      pending = null;
    });
    return query => { fold.open = false; pending = query; view.clear(); };
  }
  const prepareSessions = lazyChannelSection("sessions-fold", sessionsView);
  const prepareReports = lazyChannelSection("metadata-fold", metadataHistoryView);

  function startSearch(event) {
    if (event) event.preventDefault();
    dismissLoginSuggestions("history");
    try {
      const account = login($("search-account").value, true);
      const channel = login($("search-channel").value, true);
      if (!account && !channel) throw new Error("Enter a viewer login, a channel login, or both.");
      searchQuery = { account, channel, limit: Number($("search-limit").value), source: evidenceSource("search-source"), ...timeRange("search") };
      $("search-account").value = account;
      $("search-channel").value = channel;
      $("history-start").hidden = true;
      $("history-title").classList.add("sr-only");
      $("default-dates").textContent = searchQuery.from || searchQuery.to ? "Search dates" : "Last 7 days";
      $("history-broadcasts").hidden = false;
      $("history-broadcasts").disabled = false;
      $("open-channel-broadcasts").disabled = false;
      setFilters("search", false);
      message("search-message", "");
      const { source, ...ircQuery } = searchQuery;
      const irc = source !== "community", community = source !== "irc";
      $("irc-history").hidden = !irc;
      $("community-history").hidden = !community;
      $("relationships-section").hidden = !irc;
      $("history-show-relationships").textContent = account ? "IRC channels" : "IRC accounts";
      $("timeline-title").textContent = account ? "@" + account + (channel ? " in #" + channel : "") : "#" + channel;
      const showTimeline = Boolean(account || channel && community);
      $("timeline-range-form").hidden = !showTimeline;
      timelineRangeControls.disabled = !showTimeline;
      timelineRange.value = "";
      $("timeline-custom-dates").hidden = true;
      historyTimelineDates = null;
      message("timeline-range-message", "");
      for (const view of [eventsView, relationshipsView, visitsView, communityView, presenceView]) view.clear();
      if (showTimeline) timelineView.clear();
      $("history-show-timeline").textContent = account ? "Timeline" : "Community timeline";
      if (!showTimeline) timelinePrompt(timelineView, "timeline", "Enter an exact account login to show its timeline. A channel filter is optional.");
      $("channel-context").hidden = !channel || !irc;
      $("sessions-channel").textContent = channel ? "All sessions for #" + channel : "";
      prepareReports(channel && irc ? ircQuery : null);
      prepareSessions(channel && irc ? ircQuery : null);
      renderMetadata();
      historyViews.reset({
        timeline: showTimeline && (() => timelineView.reset(searchQuery)),
        relationships: irc && (() => relationshipsView.reset(ircQuery)),
        visits: irc && (() => visitsView.reset(ircQuery)),
        events: irc && (() => eventsView.reset(ircQuery)),
        community: community && (() => communityView.reset(searchQuery)),
        context: channel && irc && (() => {}),
      }, account || !irc ? "timeline" : "relationships");
    } catch (error) { message("search-message", failure(error), "error"); }
  }

  const broadcastEventsView = pagedView("broadcast-events", (query, before) => api(url("/api/broadcasts/" + encodeURIComponent(query.id) + "/observations", { account: query.account, from: query.from, to: query.to, limit: 50, before })), (data) => {
    $("broadcast-evidence-scope").textContent = data.association_scope || "Chat events received in this channel during a confirmed broadcast window; not evidence of video watching.";
    return eventTable(data);
  });

  const broadcastAccountsView = pagedView("broadcast-accounts", (query, offset) => api(url("/api/broadcasts/" + encodeURIComponent(query.id) + "/accounts", { account: query.account, from: query.from, to: query.to, source: query.source, limit: 50, offset })), (data) => {
    const accounts = rows(data, "accounts");
    const wrapper = node("div");
    wrapper.append(node("h3", "Observed and inferred chat account associations"), node("p", data.explanation || "Positive receipts in the confirmed broadcast window are observed evidence. Earlier receipts can support separately labeled uncertain inferences. Neither establishes video watching or complete membership.", "table-note"));
    if (data.summary) {
      const summary = node("dl", null, "card detail-list");
      if (data.summary.account_count !== undefined) detail(summary, "Associated accounts", count(data.summary.account_count));
      if (data.summary.observed_account_count !== undefined) detail(summary, "Accounts observed in window", count(data.summary.observed_account_count));
      if (data.summary.inferred_only_account_count !== undefined) detail(summary, "Inferred-only accounts", count(data.summary.inferred_only_account_count));
      if (data.summary.visit_count !== undefined) detail(summary, "Supported visits", count(data.summary.visit_count));
      if (data.summary.positive_observation_count !== undefined) detail(summary, "Positive receipts", count(data.summary.positive_observation_count));
      if (data.summary.community_account_count !== undefined) detail(summary, "Accounts with Community receipts", count(data.summary.community_account_count));
      if (data.summary.community_receipt_count !== undefined) detail(summary, "Community receipts", count(data.summary.community_receipt_count));
      wrapper.append(summary);
    }
    if (!accounts.length) { wrapper.append(empty("No matching chat association is supported for this broadcast. This does not prove nobody was present.")); return wrapper; }
    wrapper.append(table(["Account", "Association evidence", "First IRC positive receipt in window", "Last IRC positive receipt in window", "IRC supported visits", "IRC positive receipts in window"], accounts, (item) => {
      const row = node("tr");
      const observed = item.state === "observed" || item.association_basis === "positive_receipts" || item.positive_observation_count > 0;
      const basis = node("div");
      basis.append(badge(observed ? "Observed" : "Inferred — uncertain", observed ? "good" : "warning"));
      if (Array.isArray(item.sources)) basis.append(node("span", "Sources: " + item.sources.map((source) => source === "community" ? "Community" : source === "irc" ? "IRC" : "Unknown").join(", "), "secondary-line"));
      if (item.community_receipt_count > 0) {
        basis.append(node("span", `${count(item.community_receipt_count)} Community receipts; server freshness unknown. No visit interval is inferred.`, "secondary-line"));
        const received = node("span", "Community first / latest: ", "secondary-line"); received.append(timestamp(item.community_first_received_at), node("span", " / "), timestamp(item.community_last_received_at)); basis.append(received);
      }
      if (item.prior_observed_at) { const prior = node("span", "Supporting earlier receipt: ", "secondary-line"); prior.append(timestamp(item.prior_observed_at)); basis.append(prior); }
      basis.append(node("span", item.explanation || (item.association_basis === "community_receipts" ? "Community response receipt within the confirmed window; no interval is inferred." : observed ? "Positive receipt within the confirmed window." : "Earlier positive receipt without a recorded departure or gap; continuous presence remains unknown."), "secondary-line"));
      row.append(cell(historyLink(item.account, item.account, item.channel || data.broadcast && data.broadcast.channel || "")), cell(basis), cell(item.first_observed_at ? timestamp(item.first_observed_at) : "No positive receipt in window", "time"), cell(item.last_observed_at ? timestamp(item.last_observed_at) : "No positive receipt in window", "time"), cell(count(item.visit_count), "number"), cell(count(item.positive_observation_count), "number"));
      return row;
    }, "Account summaries within the selected broadcast and time bounds"));
    return wrapper;
  }, true);

  let broadcastOpener = null;
  function openBroadcast(item, query, opener) {
    if (!Number.isSafeInteger(item.id) || item.id < 1 || $("broadcasts-results").classList.contains("stale")) return;
    broadcastOpener = opener;
    $("broadcast-evidence").hidden = false;
    $("broadcast-evidence-title").textContent = `${item.channel} · ${item.title || "Untitled broadcast"}`;
    $("broadcast-list").hidden = true;
    $("broadcast-evidence-scope").textContent = "Chat records during the confirmed broadcast window. Viewing time is unknown.";
    const irc = query.source !== "community", community = query.source !== "irc";
    $("broadcast-community").hidden = !community;
    $("broadcast-irc-evidence").hidden = !irc;
    for (const view of [broadcastEventsView, broadcastAccountsView, broadcastVisitsView, broadcastCommunityView]) view.clear();
    const range = { account: query.account, from: query.from, to: query.to };
    const scope = { ...range, broadcast_id: item.id, channel: item.channel };
    const chart = query.account || community;
    if (chart) broadcastTimelineView.clear();
    $("broadcast-show-broadcast-timeline").textContent = query.account ? "Timeline" : "Community timeline";
    if (!chart) timelinePrompt(broadcastTimelineView, "broadcast-timeline", "Search broadcasts with an exact account login, then open a summary to show its timeline.");
    broadcastViews.reset({
      "broadcast-timeline": chart && (() => broadcastTimelineView.reset({ ...scope, source: query.account ? query.source : "community" })),
      "broadcast-accounts": irc && (() => broadcastAccountsView.reset({ id: item.id, ...range, source: query.source })),
      "broadcast-community": community && (() => broadcastCommunityView.reset({ ...scope, limit: 100 })),
      "broadcast-visits": irc && (() => broadcastVisitsView.reset({ broadcast_id: item.id, ...range, limit: 50 })),
      "broadcast-events": irc && (() => broadcastEventsView.reset({ id: item.id, ...range })),
    }, query.account || !irc ? "broadcast-timeline" : "broadcast-accounts");
    $("back-broadcasts").focus({ preventScroll: true });
    $("broadcast-evidence").scrollIntoView({ behavior: "auto", block: "start" });
  }

  $("back-broadcasts").addEventListener("click", () => {
    $("broadcast-evidence").hidden = true;
    $("broadcast-list").hidden = false;
    broadcastTimelineView.clear();
    const target = broadcastOpener && $("broadcasts-results").contains(broadcastOpener) ? broadcastOpener : $("broadcasts-submit");
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest" });
    broadcastOpener = null;
  });

  const broadcastsView = pagedView("broadcasts", (query, before) => api(url("/api/broadcasts", { ...query, before })), (data, query) => {
    const broadcasts = rows(data, "broadcasts");
    if (!broadcasts.length) return empty("No matching broadcasts are stored. Metadata may be unavailable; chat collection and its history remain independent.");
    const result = node("div");
    if (query.account) result.append(node("p", "Matches include observed and inferred chat activity. Open a broadcast to see the difference.", "table-note"));
    result.append(table(["Channel and title", "Started", "Last seen live", "First offline check", "Details"], broadcasts, (item) => {
      const row = node("tr");
      const identity = node("div");
      identity.append(historyLink(item.channel, "", item.channel), node("p", item.title || "Untitled broadcast"), node("span", [item.game_name, item.language].filter(Boolean).join(" · ") || "Category not recorded", "secondary-line"));
      const evidence = button("Open broadcast", () => openBroadcast(item, query, evidence));
      evidence.setAttribute("aria-label", "Open broadcast by " + item.channel + " · " + (item.title || "Untitled broadcast"));
      row.append(cell(identity), cell(timestamp(item.started_at), "time"), cell(timestamp(item.last_live_at), "time"), cell(timestamp(item.offline_observed_at), "time"), cell(evidence));
      return row;
    }, `${count(broadcasts.length)} reported broadcasts on this page · missing not-live reports do not prove a broadcast is still live`));
    return result;
  });

  function startBroadcastSearch(event) {
    if (event) event.preventDefault();
    dismissLoginSuggestions("broadcasts");
    try {
      broadcastQuery = { channel: login($("broadcasts-channel").value, true), account: login($("broadcasts-account").value, true), source: evidenceSource("broadcasts-source"), limit: 50, ...timeRange("broadcasts") };
      $("broadcasts-channel").value = broadcastQuery.channel;
      $("broadcasts-account").value = broadcastQuery.account;
      $("broadcast-evidence").hidden = true;
      broadcastEventsView.clear();
      broadcastAccountsView.clear();
      broadcastVisitsView.clear();
      broadcastTimelineView.clear();
      broadcastCommunityView.clear();
      broadcastOpener = null;
      $("broadcast-list").hidden = false;
      setFilters("broadcasts", false);
      broadcastsView.reset(broadcastQuery);
    } catch (error) { message("broadcasts-message", failure(error), "error"); }
  }

  $("add-channels-form").addEventListener("submit", addChannels);
  function markCommunitySettingsDirty() {
    communityDirty = true; updateCommunityIntervalLabel(); message("community-settings-message", "Community settings changed. Save to apply them.", "warning");
  }
  for (const id of ["community-enabled", "community-interval", "community-cadence"]) $(id).addEventListener("input", markCommunitySettingsDirty);
  $("community-cadence").addEventListener("change", markCommunitySettingsDirty);
  $("community-settings-form").addEventListener("submit", (event) => { event.preventDefault(); return changeCommunity("settings"); });
  $("community-login").addEventListener("click", () => changeCommunity("login"));
  $("community-resume").addEventListener("click", () => changeCommunity("resume"));
  $("collection-mode").addEventListener("change", () => { settingsDirty = true; message("settings-message", "Policy changed. Save to apply it.", "warning"); });
  $("settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (settingsSaving || stopping) return;
    settingsSaving = true;
    settingsGeneration += 1;
    $("save-settings").disabled = true;
    const collection_mode = $("collection-mode").value;
    message("settings-message", "Saving collection policy…");
    try {
      settings = await api("/api/settings", { method: "PATCH", body: { collection_mode } });
      settingsDirty = $("collection-mode").value !== collection_mode;
      message("settings-message", settingsDirty ? "Policy saved. Your newer selection is not saved yet." : "Collection policy saved. Unknown metadata keeps chat observation running.", settingsDirty ? "warning" : "success");
      renderChannels(); refreshStatus();
    } catch (error) { message("settings-message", failure(error), "error"); }
    finally { settingsSaving = false; $("save-settings").disabled = false; }
  });
  $("presence-form").addEventListener("submit", (event) => {
    event.preventDefault();
    try {
      if (!searchQuery || !searchQuery.channel) throw new Error("Search a channel before inspecting a time.");
      if ($("history-broadcasts").disabled) throw new Error("Run the updated search before inspecting a time.");
      presenceView.reset({ channel: searchQuery.channel, account: searchQuery.account, at: dateInput("presence-at", { required: true }), limit: searchQuery.limit });
    } catch (error) { message("presence-message", failure(error), "error"); }
  });
  $("presence-at").addEventListener("input", () => presenceView.markStale());
  $("stop-app").addEventListener("click", () => {
    if (stopping) return;
    $("stop-confirmation").hidden = false;
    $("confirm-stop").focus({ preventScroll: true });
  });
  $("cancel-stop").addEventListener("click", () => { $("stop-confirmation").hidden = true; $("stop-app").focus({ preventScroll: true }); });
  $("confirm-stop").addEventListener("click", async () => {
    if (stopping) return;
    stopping = true;
    $("confirm-stop").disabled = true;
    $("cancel-stop").disabled = true;
    message("stop-message", "Requesting graceful shutdown…");
    try {
      const response = await api("/api/shutdown", { method: "POST", body: {} });
      if (response.state !== "stopping") throw new Error("The app did not acknowledge a shutdown request.");
      $("stop-confirmation").hidden = true;
      $("stop-app").disabled = true;
      $("add-channels").disabled = true;
      $("save-settings").disabled = true;
      $("stopped-message").hidden = false;
      $("stopped-message").textContent = "Veylurk accepted the stop request and is shutting down. Collection will stop; stored history is retained.";
      $("connection-status").textContent = "Stopping";
      $("connection-status").className = "badge warning";
      message("stop-message", "Shutdown requested. Restart Veylurk to collect again.");
      renderChannels();
      $("stop-message").focus({ preventScroll: true });
    } catch (error) {
      stopping = false;
      $("confirm-stop").disabled = false;
      $("cancel-stop").disabled = false;
      message("stop-message", failure(error) + " Shutdown was not confirmed.", "error");
    }
  });
  $("search-form").addEventListener("submit", startSearch);
  $("broadcasts-form").addEventListener("submit", startBroadcastSearch);
  $("refresh-status").addEventListener("click", () => refreshStatus(true));
  function markHistoryFiltersStale() {
    historyViews.markStale();
    $("history-broadcasts").disabled = true;
    $("open-channel-broadcasts").disabled = true;
    if (searchQuery) message("search-message", "Filters changed. Search again to apply your changes.", "warning");
    timelineRangeControls.disabled = true;
    eventsView.markStale(); relationshipsView.markStale(); sessionsView.markStale(); visitsView.markStale(); metadataHistoryView.markStale(); presenceView.markStale(); timelineView.markStale(); communityView.markStale();
  }
  function markBroadcastFiltersStale() {
    broadcastViews.markStale();
    broadcastsView.markStale(); broadcastEventsView.markStale(); broadcastAccountsView.markStale(); broadcastVisitsView.markStale(); broadcastTimelineView.markStale(); broadcastCommunityView.markStale();
  }
  for (const id of ["search-account", "search-channel", "search-source", "search-limit", "search-from", "search-to"]) $(id).addEventListener("input", markHistoryFiltersStale);
  for (const id of ["broadcasts-account", "broadcasts-channel", "broadcasts-source", "broadcasts-from", "broadcasts-to"]) $(id).addEventListener("input", markBroadcastFiltersStale);
  for (const [id, kind] of [["search-account", "account"], ["search-channel", "channel"]]) attachLoginSuggestions(id, kind, "history", markHistoryFiltersStale);
  for (const [id, kind] of [["broadcasts-account", "account"], ["broadcasts-channel", "channel"]]) attachLoginSuggestions(id, kind, "broadcasts", markBroadcastFiltersStale);
  function findBroadcasts() {
    if (!searchQuery || $("history-broadcasts").disabled) return;
    $("broadcasts-channel").value = searchQuery.channel;
    $("broadcasts-account").value = searchQuery.account;
    $("broadcasts-from").value = $("search-from").value;
    $("broadcasts-to").value = $("search-to").value;
    $("broadcasts-source").value = evidenceSource("search-source");
    navigate("broadcasts"); startBroadcastSearch();
  }
  $("open-channel-broadcasts").addEventListener("click", findBroadcasts);
  $("history-broadcasts").addEventListener("click", findBroadcasts);
  window.addEventListener("hashchange", showSection);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshStatus(); else { dismissLoginSuggestions(); if (activeTimelineCancel) activeTimelineCancel(); } });
  showSection();
  refreshStatus();
  setInterval(() => { if (!document.hidden) refreshStatus(); }, 15000);
})();
