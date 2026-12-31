//! Optional serial Community sampling. IRC and Community retain separate evidence models.
use crate::store::{self, *};
use axum::{
    extract::{rejection::JsonRejection, rejection::QueryRejection, Query, State},
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use chrono::{SecondsFormat, Utc};
use community_source::host::{
    CleanupDiagnostics, FaultReport, HostEvent, HostHandle, HostOptions, HostTermination,
    HostTerminationReason, PrimaryFailure, SourceSample, WindowDismissal, WorkerDiagnostics,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf, sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc, oneshot, watch, RwLock},
    time::Instant,
};

const START_GAP: Duration = Duration::from_secs(30);
const JOB_TIMEOUT: Duration = Duration::from_secs(85);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(15);
const CONTROL_REPLY_TIMEOUT: Duration = Duration::from_secs(14);

fn integrity_recheck_delay(count: u32) -> Duration {
    Duration::from_secs(3600 * (1u64 << count.saturating_sub(1).min(3)))
}

fn remaining_wait(at: &str, wait: Duration) -> Duration {
    let elapsed = chrono::DateTime::parse_from_rfc3339(at)
        .ok()
        .and_then(|then| Utc::now().signed_duration_since(then).to_std().ok())
        .unwrap_or_default();
    wait.saturating_sub(elapsed)
}

fn integrity_outage_delay(count: u32) -> Duration {
    Duration::from_secs(15 * 60 * (1u64 << count.saturating_sub(1).min(3)))
}

fn worker_retry_delay(attempts: u32) -> Duration {
    Duration::from_secs(
        5u64.saturating_mul(1u64 << attempts.saturating_sub(1).min(4))
            .min(60),
    )
}

#[derive(Clone, Serialize)]
pub struct Status {
    pub settings: CommunitySettings,
    pub state: &'static str,
    pub paused: bool,
    pub persisted_pause_reason: Option<CommunityPauseReason>,
    pub last_error: Option<&'static str>,
    pub active_channel: Option<String>,
    pub next_channel: Option<String>,
    pub next_due_at_utc: Option<String>,
    pub last_received_at_utc: Option<String>,
    pub last_received_channel: Option<String>,
    /// Committed receipts following first-party verification since startup.
    pub site_checks_completed: u64,
    pub selected_channels: usize,
    pub delayed_channels: usize,
    pub global_start_gap_seconds: u64,
    pub achieved_interval_seconds: Option<f64>,
    pub last_returned_accounts: Option<usize>,
    pub cleanup_confirmed: Option<bool>,
    pub primary_failure: Option<PrimaryFailure>,
    pub cleanup_diagnostics: Option<CleanupDiagnostics>,
    pub host_termination: Option<HostTermination>,
    pub window_dismissal: Option<WindowDismissal>,
    pub worker: Option<WorkerDiagnostics>,
    pub worker_recovery: Option<WorkerRecoveryStatus>,
    pub channels: Vec<ChannelCadenceStatus>,
}

#[derive(Clone, Serialize)]
pub struct WorkerRecoveryStatus {
    pub state: &'static str,
    pub attempts: u32,
    pub next_retry_at_utc: Option<String>,
    pub cleanup_confirmed: bool,
    pub last_fault: FaultReport,
}

#[derive(Clone, Serialize)]
pub struct ChannelCadenceStatus {
    pub channel: String,
    pub effective_interval_seconds: u32,
    pub cadence_basis: CadenceBasis,
    pub reported_chatters: Option<u64>,
    pub viewer_category_rows: Option<u64>,
    pub achieved_interval_seconds: Option<f64>,
    pub failures: u32,
    pub next_eligible_at_utc: Option<String>,
    pub last_received_at_utc: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CadenceBasis {
    Fixed,
    Adaptive,
    NoSample,
    MissingReportedCount,
    ZeroReportedCount,
    NoViewerRows,
    InconsistentCounts,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
struct CommunitySettingsUpdate {
    enabled: bool,
    target_interval_seconds: u32,
    cadence_mode: Option<CommunityCadenceMode>,
}

impl From<CommunitySettings> for CommunitySettingsUpdate {
    fn from(value: CommunitySettings) -> Self {
        Self {
            enabled: value.enabled,
            target_interval_seconds: value.target_interval_seconds,
            cadence_mode: Some(value.cadence_mode),
        }
    }
}

#[derive(Clone, Copy)]
enum ControlReply {
    Accepted,
    Settings(CommunitySettings),
}

enum Command {
    Settings(CommunitySettingsUpdate),
    Login,
    Resume,
}
type Reply = oneshot::Sender<Result<ControlReply, &'static str>>;

#[derive(Clone)]
pub struct Community {
    store: Store,
    status: Arc<RwLock<Status>>,
    commands: mpsc::Sender<(Command, Reply)>,
}

pub struct Coordinator {
    service: Community,
    commands: mpsc::Receiver<(Command, Reply)>,
    profile_dir: PathBuf,
    host: Option<HostHandle>,
    ready: bool,
    ready_deadline: Option<Instant>,
    watchdog_stop: Option<&'static str>,
    run_id: Option<i64>,
    pending: Option<Pending>,
    settings: CommunitySettings,
    paused: bool,
    persisted_pause: Option<CommunityPauseReason>,
    schedule: BTreeMap<String, Schedule>,
    next_start: Instant,
    integrity_outages: u32,
    integrity_recheck: Option<(String, u32)>,
    job_id: u64,
    retiring: bool,
    // All recovery work runs in this coordinator, never in a detached timer.
    // Dropping a host also drops its private event receiver/generation.
    recovery_retry_at: Option<Instant>,
    worker_failures: u32,
    worker_fault_pending: bool,
    replacement_safe: bool,
    host_generation: u64,
    quarantine_observed: bool,
    quarantine_ticket: Option<u64>,
    shutdown: Option<watch::Receiver<bool>>,
    #[cfg(test)]
    host_start_attempts: usize,
}
struct Pending {
    job_id: u64,
    sample_id: i64,
    channel: String,
    started: Instant,
    cancelled: bool,
    source_failure: Option<CommunityFailureCode>,
    started_at_utc: String,
}
struct Schedule {
    cadence_due: Instant,
    retry_not_before: Instant,
    last_attempt: Option<Instant>,
    counts: Option<SampleCounts>,
    failures: u32,
    last_receipt_ms: Option<i64>,
    last_received_at_utc: Option<String>,
    achieved_interval_seconds: Option<f64>,
}

#[derive(Clone, Copy)]
struct SampleCounts {
    reported_chatters: Option<u64>,
    viewer_rows: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct CadenceDecision {
    seconds: u32,
    basis: CadenceBasis,
}

impl Schedule {
    fn new(now: Instant) -> Self {
        Self {
            cadence_due: now,
            retry_not_before: now,
            last_attempt: None,
            counts: None,
            failures: 0,
            last_receipt_ms: None,
            last_received_at_utc: None,
            achieved_interval_seconds: None,
        }
    }
    fn eligible(&self) -> Instant {
        self.cadence_due.max(self.retry_not_before)
    }
    fn rebase(&mut self, settings: CommunitySettings, now: Instant) {
        let Some(anchor) = self.last_attempt else {
            return;
        };
        let candidate = anchor + Duration::from_secs(cadence(settings, self.counts).seconds.into());
        // Changing settings never postpones an already overdue opportunity.
        self.cadence_due = if self.cadence_due <= now {
            self.cadence_due.min(candidate)
        } else {
            candidate
        };
    }
}

fn cadence(settings: CommunitySettings, counts: Option<SampleCounts>) -> CadenceDecision {
    let base = settings.target_interval_seconds;
    let fallback = |basis| CadenceDecision {
        seconds: base,
        basis,
    };
    if settings.cadence_mode == CommunityCadenceMode::Fixed {
        return fallback(CadenceBasis::Fixed);
    }
    let Some(counts) = counts else {
        return fallback(CadenceBasis::NoSample);
    };
    let Some(population) = counts.reported_chatters else {
        return fallback(CadenceBasis::MissingReportedCount);
    };
    if population == 0 {
        return fallback(CadenceBasis::ZeroReportedCount);
    }
    if counts.viewer_rows == 0 {
        return fallback(CadenceBasis::NoViewerRows);
    }
    if population < counts.viewer_rows {
        return fallback(CadenceBasis::InconsistentCounts);
    }
    // A scheduling heuristic only. These source counts do not validate a
    // population, independent sampling, coverage or an absence probability.
    let numerator = u128::from(base) * u128::from(counts.viewer_rows);
    let denominator = u128::from(population);
    let seconds = numerator.div_ceil(denominator).max(30);
    CadenceDecision {
        seconds: u32::try_from(seconds).expect("k <= N bounds the target by its validated base"),
        basis: CadenceBasis::Adaptive,
    }
}

type ApiResult = Result<Json<Value>, (StatusCode, Json<Value>)>;
fn error(status: StatusCode, code: &str) -> (StatusCode, Json<Value>) {
    let message = match code {
        "invalid_query" => "Check the Community filters and settings.",
        "storage_unavailable" => "Community history or settings could not be saved or read.",
        "busy" => "Community controls are busy. Try again shortly.",
        "disabled" => "Enable Community sampling before resuming.",
        "cleanup_unconfirmed" => {
            "The browser did not confirm shutdown. Restart Veylurk before resuming."
        }
        _ => "The Community source is unavailable. Check its status.",
    };
    (
        status,
        Json(json!({"error":{"code":code,"message":message}})),
    )
}
fn storage_error(e: StoreError) -> (StatusCode, Json<Value>) {
    match e {
        StoreError::Invalid => error(StatusCode::BAD_REQUEST, "invalid_query"),
        StoreError::NotFound => error(StatusCode::NOT_FOUND, "invalid_query"),
        StoreError::ReadWaitTimeout => error(StatusCode::SERVICE_UNAVAILABLE, "read_wait_timeout"),
        _ => error(StatusCode::SERVICE_UNAVAILABLE, "storage_unavailable"),
    }
}

impl Community {
    pub async fn initialize(
        store: Store,
        profile_dir: PathBuf,
    ) -> Result<(Self, Coordinator), StoreError> {
        let settings = store.community_settings().await?;
        let persisted_pause = store.community_pause().await?;
        let (wait, integrity_outages, integrity_recheck) = match store
            .community_retry_tail(CommunityFailureCode::IntegrityUnknown)
            .await?
        {
            Some((channel, at, count)) => (
                remaining_wait(&at, integrity_recheck_delay(count)),
                0,
                Some((channel, count)),
            ),
            None => match store
                .community_retry_tail(CommunityFailureCode::IntegrityUnavailable)
                .await?
            {
                Some((_, at, count)) => (
                    remaining_wait(&at, integrity_outage_delay(count)),
                    count,
                    None,
                ),
                None => (Duration::ZERO, 0, None),
            },
        };
        let status = Arc::new(RwLock::new(Status {
            settings,
            state: if persisted_pause.is_some() {
                "paused"
            } else if settings.enabled {
                "starting"
            } else {
                "disabled"
            },
            paused: persisted_pause.is_some(),
            persisted_pause_reason: persisted_pause,
            last_error: persisted_pause
                .map(|reason| reason.code())
                .or_else(|| integrity_recheck.as_ref().map(|_| "integrity_unknown"))
                .or_else(|| (!wait.is_zero()).then_some("integrity_unavailable")),
            active_channel: None,
            next_channel: None,
            next_due_at_utc: None,
            last_received_at_utc: None,
            last_received_channel: None,
            site_checks_completed: 0,
            selected_channels: 0,
            delayed_channels: 0,
            global_start_gap_seconds: START_GAP.as_secs(),
            achieved_interval_seconds: None,
            last_returned_accounts: None,
            cleanup_confirmed: None,
            primary_failure: None,
            cleanup_diagnostics: None,
            host_termination: None,
            window_dismissal: None,
            worker: None,
            worker_recovery: None,
            channels: Vec::new(),
        }));
        let (commands, receiver) = mpsc::channel(8);
        let service = Self {
            store,
            status,
            commands,
        };
        let runner = Coordinator {
            service: service.clone(),
            commands: receiver,
            profile_dir,
            host: None,
            ready: false,
            ready_deadline: None,
            watchdog_stop: None,
            run_id: None,
            pending: None,
            settings,
            paused: persisted_pause.is_some(),
            persisted_pause,
            schedule: BTreeMap::new(),
            next_start: Instant::now() + wait,
            integrity_outages,
            integrity_recheck,
            job_id: 0,
            retiring: false,
            recovery_retry_at: None,
            worker_failures: 0,
            worker_fault_pending: false,
            replacement_safe: false,
            host_generation: 0,
            quarantine_observed: false,
            quarantine_ticket: None,
            shutdown: None,
            #[cfg(test)]
            host_start_attempts: 0,
        };
        Ok((service, runner))
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/api/community/status", get(status))
            .route(
                "/api/community/settings",
                get(settings).patch(update_settings),
            )
            .route("/api/community/login", post(login))
            .route("/api/community/resume", post(resume))
            .route("/api/community/receipts", get(receipts))
            .with_state(self.clone())
    }
    async fn command(&self, command: Command) -> ApiResult {
        let (reply, response) = oneshot::channel();
        self.commands
            .try_send((command, reply))
            .map_err(|_| error(StatusCode::SERVICE_UNAVAILABLE, "busy"))?;
        match tokio::time::timeout(CONTROL_REPLY_TIMEOUT, response).await {
            Ok(Ok(Ok(ControlReply::Accepted))) => Ok(Json(json!({"accepted":true}))),
            Ok(Ok(Ok(ControlReply::Settings(settings)))) => Ok(Json(json!(settings))),
            Ok(Ok(Err(code))) => Err(error(StatusCode::SERVICE_UNAVAILABLE, code)),
            _ => Err(error(StatusCode::SERVICE_UNAVAILABLE, "busy")),
        }
    }
}

async fn status(State(service): State<Community>) -> Json<Status> {
    Json(service.status.read().await.clone())
}
async fn settings(State(service): State<Community>) -> ApiResult {
    Ok(Json(json!(service
        .store
        .community_settings()
        .await
        .map_err(storage_error)?)))
}
async fn update_settings(
    State(service): State<Community>,
    input: Result<Json<CommunitySettingsUpdate>, JsonRejection>,
) -> ApiResult {
    let Json(input) = input.map_err(|_| error(StatusCode::BAD_REQUEST, "invalid_query"))?;
    if !(30..=86_400).contains(&input.target_interval_seconds) {
        return Err(error(StatusCode::BAD_REQUEST, "invalid_query"));
    }
    service.command(Command::Settings(input)).await
}
async fn login(
    State(service): State<Community>,
    input: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    empty_body(input)?;
    service.command(Command::Login).await
}
async fn resume(
    State(service): State<Community>,
    input: Result<Json<Value>, JsonRejection>,
) -> ApiResult {
    empty_body(input)?;
    service.command(Command::Resume).await
}
fn empty_body(input: Result<Json<Value>, JsonRejection>) -> Result<(), (StatusCode, Json<Value>)> {
    match input {
        Ok(Json(Value::Object(object))) if object.is_empty() => Ok(()),
        _ => Err(error(StatusCode::BAD_REQUEST, "invalid_query")),
    }
}
async fn receipts(
    State(service): State<Community>,
    query: Result<Query<CommunityReceiptQuery>, QueryRejection>,
) -> ApiResult {
    let Query(query) = query.map_err(|_| error(StatusCode::BAD_REQUEST, "invalid_query"))?;
    Ok(Json(json!(service
        .store
        .community_receipts(query)
        .await
        .map_err(storage_error)?)))
}

impl Coordinator {
    pub async fn run(
        mut self,
        mut selected: watch::Receiver<Vec<String>>,
        mut shutdown: watch::Receiver<bool>,
    ) -> Result<(), StoreError> {
        self.shutdown = Some(shutdown.clone());
        // In-flight work needs prompt event delivery. A dormant worker has
        // no scheduled samples and can report lifecycle events at a lower rate.
        let result = async {
            // A watch receiver marks updates seen when changed() completes.
            // Reconcile on that wake or on changes racing a different wake.
            let mut reconcile = true;
            loop {
                if *shutdown.borrow() { break; }
                if reconcile || selected.has_changed().unwrap_or(false) {
                    self.sync_channels(&selected.borrow_and_update());
                    reconcile = false;
                }
                self.events().await?;
                self.step().await?;
                self.refresh_status().await;
                let active = self.settings.enabled && !self.paused && !self.schedule.is_empty();
                let poll = if self.pending.is_none() && !active && self.ready && self.watchdog_stop.is_none() {
                    Duration::from_secs(2)
                } else {
                    Duration::from_millis(250)
                };
                tokio::select! {
                    _ = tokio::time::sleep(poll), if self.host.is_some() || active => {},
                    changed = selected.changed() => { if changed.is_err() { break; } reconcile = true; },
                    changed = shutdown.changed() => { if changed.is_err() { break; } },
                    command = self.commands.recv() => {
                        let Some((command, reply)) = command else { break; };
                        if reply.is_closed() { continue; }
                        if matches!(command, Command::Resume) && !self.settings.enabled {
                            let _ = reply.send(Err("disabled"));
                            continue;
                        }
                        if !matches!(command, Command::Settings(CommunitySettingsUpdate { enabled: false, .. }))
                            && self.cleanup_blocks_host().await
                        {
                            if matches!(command, Command::Login) {
                                self.cancel_recovery().await;
                                self.worker_fault_pending = false;
                                self.paused = true;
                            }
                            let _ = reply.send(Err("cleanup_unconfirmed"));
                            continue;
                        }
                        let answer = self.control(command).await;
                        let fatal = answer.is_err();
                        let _ = reply.send(answer.as_ref().copied().map_err(|_| "storage_unavailable"));
                        if fatal { answer?; }
                    }
                }
            }
            Ok(())
        }.await;
        let cleanup = self.retire(CommunityRunEndReason::Shutdown).await;
        let mut status = self.service.status.write().await;
        status.state = if result.is_err() || cleanup.is_err() {
            "storage_error"
        } else {
            "stopped"
        };
        result.and(cleanup)
    }

    fn sync_channels(&mut self, channels: &[String]) {
        self.schedule
            .retain(|channel, _| channels.contains(channel));
        let now = Instant::now();
        for channel in channels {
            self.schedule
                .entry(channel.clone())
                .or_insert_with(|| Schedule::new(now));
        }
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| !channels.contains(&pending.channel) && !pending.cancelled)
        {
            if let Some(host) = &self.host {
                host.cancel();
            }
            if let Some(pending) = &mut self.pending {
                pending.cancelled = true;
            }
        }
    }

    async fn pause(&mut self, code: &'static str) {
        self.cancel_recovery().await;
        self.paused = true;
        let mut status = self.service.status.write().await;
        status.last_error = Some(code);
        status.paused = true;
        status.state = "paused";
    }

    async fn pause_source(&mut self, code: &'static str) -> Result<(), StoreError> {
        self.quarantine_ticket = None;
        self.worker_fault_pending = false;
        let requested = match code {
            "authentication_denied" | "signed_in_ui_lost" => {
                CommunityPauseReason::AuthenticationDenied
            }
            "integrity_denied" => CommunityPauseReason::IntegrityDenied,
            "challenge_denied" => CommunityPauseReason::ChallengeDenied,
            "rate_limited" => CommunityPauseReason::RateLimited,
            "cleanup_unconfirmed"
            | "controller_cleanup_unconfirmed"
            | "operator_cancelled"
            | "worker_failed"
            | "worker_start_failed"
            | "worker_protocol_failure"
            | "worker_stalled"
            | "worker_shutdown_timeout" => CommunityPauseReason::CleanupUnconfirmed,
            _ => CommunityPauseReason::SourceDenied,
        };
        // Retain the first source barrier, including historically ambiguous
        // source_denied values. Cleanup has its own independent diagnostics.
        let retained_source = self
            .persisted_pause
            .filter(|reason| *reason != CommunityPauseReason::CleanupUnconfirmed);
        let reason = retained_source.unwrap_or(requested);
        let pause_code = if let Some(retained) = retained_source {
            retained.code()
        } else if requested == CommunityPauseReason::CleanupUnconfirmed {
            requested.code()
        } else {
            code
        };
        // Close admission even if the durable barrier cannot be committed.
        // The caller propagates that storage failure and the coordinator stops.
        if requested == CommunityPauseReason::CleanupUnconfirmed {
            self.replacement_safe = false;
            self.service.status.write().await.cleanup_confirmed = Some(false);
        }
        self.pause(pause_code).await;
        if let Some(recovery) = &mut self.service.status.write().await.worker_recovery {
            if recovery.state == "cancelled" {
                recovery.state = "blocked";
            }
        }
        if self.persisted_pause != Some(reason) {
            self.service.store.set_community_pause(Some(reason)).await?;
            self.persisted_pause = Some(reason);
            self.service.status.write().await.persisted_pause_reason = Some(reason);
        }
        Ok(())
    }

    async fn ensure_host(&mut self) -> bool {
        if self.host.is_some() {
            return true;
        }
        if self.cleanup_blocks_host().await {
            return false;
        }
        if self.stopping() {
            return false;
        }
        #[cfg(test)]
        {
            self.host_start_attempts += 1;
        }
        match start_host(HostOptions {
            profile_dir: self.profile_dir.clone(),
        }) {
            Ok(host) => {
                self.host = Some(host);
                self.ready_deadline = Some(Instant::now() + JOB_TIMEOUT);
                self.host_generation = self.host_generation.wrapping_add(1);
                self.quarantine_observed = false;
                self.ready = false;
                self.replacement_safe = false;
                let mut status = self.service.status.write().await;
                status.cleanup_confirmed = None;
                status.host_termination = None;
                status.window_dismissal = None;
                status.worker = None;
                if let Some(recovery) = &mut status.worker_recovery {
                    if recovery.state == "backoff" {
                        recovery.state = "restarting";
                        recovery.next_retry_at_utc = None;
                    }
                }
                true
            }
            Err(error) => {
                // A failed supervisor thread launch transfers no process ownership.
                // Keep explicit sign-in and configuration failures operator-controlled.
                if error == community_source::host::HostError::ThreadStartFailed
                    && !self.paused
                    && self.settings.enabled
                    && self.persisted_pause.is_none()
                    && !self.stopping()
                {
                    self.schedule_restart("host_unavailable", None, false).await;
                } else {
                    self.pause("host_unavailable").await;
                }
                false
            }
        }
    }

    async fn schedule_restart(
        &mut self,
        code: &'static str,
        fault: Option<FaultReport>,
        cleanup_confirmed: bool,
    ) {
        self.worker_failures = self.worker_failures.saturating_add(1);
        self.recovery_retry_at = Some(Instant::now() + worker_retry_delay(self.worker_failures));
        self.paused = false;
        let mut status = self.service.status.write().await;
        status.paused = false;
        status.last_error = Some(code);
        let last_fault = fault
            .or_else(|| status.worker_recovery.take().map(|r| r.last_fault))
            .unwrap_or_default();
        status.worker_recovery = Some(WorkerRecoveryStatus {
            state: "backoff",
            attempts: self.worker_failures,
            next_retry_at_utc: None,
            cleanup_confirmed,
            last_fault,
        });
    }

    // Keep consuming this generation's events until the supervisor proves
    // containment. A late source barrier still wins over the watchdog.
    async fn stop_stalled_host(&mut self, code: &'static str) {
        if self.paused || self.persisted_pause.is_some() || self.watchdog_stop.is_some() {
            return;
        }
        self.watchdog_stop = Some(code);
        self.ready_deadline = None;
        if let Some(host) = &self.host {
            host.shutdown();
        }
        self.service.status.write().await.last_error = Some(code);
    }

    async fn control(&mut self, command: Command) -> Result<ControlReply, StoreError> {
        match command {
            Command::Settings(update) => {
                // Resolve omitted legacy fields at dequeue time, after earlier commands.
                let settings = CommunitySettings {
                    enabled: update.enabled,
                    target_interval_seconds: update.target_interval_seconds,
                    cadence_mode: update.cadence_mode.unwrap_or(self.settings.cadence_mode),
                };
                self.service.store.set_community_settings(settings).await?;
                let was_enabled = self.settings.enabled;
                self.settings = settings;
                let now = Instant::now();
                for schedule in self.schedule.values_mut() {
                    schedule.rebase(settings, now);
                }
                if !settings.enabled {
                    self.retire(CommunityRunEndReason::Disabled).await?;
                }
                if settings.enabled && !was_enabled {
                    // Enabling does not resume an owner-operated sign-in or a denial pause.
                    self.service.status.write().await.state =
                        if self.paused { "paused" } else { "starting" };
                }
                self.service.status.write().await.settings = settings;
                return Ok(ControlReply::Settings(settings));
            }
            Command::Login => {
                self.paused = true;
                self.retire(CommunityRunEndReason::SignIn).await?;
                if self.stopping() {
                    return Ok(ControlReply::Accepted);
                }
                if self.ensure_host().await {
                    if self.stopping() {
                        return Ok(ControlReply::Accepted);
                    }
                    if self
                        .host
                        .as_ref()
                        .is_some_and(|host| host.show_login().is_err())
                    {
                        self.pause("host_unavailable").await;
                    } else {
                        self.service.status.write().await.state = "sign_in";
                    }
                }
            }
            Command::Resume => {
                if !self.settings.enabled {
                    self.pause("disabled").await;
                    return Ok(ControlReply::Accepted);
                }
                self.retire(CommunityRunEndReason::Paused).await?;
                if self.cleanup_blocks_host().await {
                    self.pause_source("cleanup_unconfirmed").await?;
                    return Ok(ControlReply::Accepted);
                }
                self.service.store.set_community_pause(None).await?;
                self.persisted_pause = None;
                self.paused = false;
                self.next_start = Instant::now().max(self.next_start);
                let mut status = self.service.status.write().await;
                status.persisted_pause_reason = None;
                status.last_error = None;
                // Old sign-in redirects must not mask a denial in the next run.
                status.primary_failure = None;
                status.state = "starting";
            }
        }
        Ok(ControlReply::Accepted)
    }

    async fn step(&mut self) -> Result<(), StoreError> {
        if self.stopping() {
            self.cancel_recovery().await;
            return Ok(());
        }
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| pending.started.elapsed() >= JOB_TIMEOUT)
        {
            self.stop_stalled_host("job_timeout").await;
        }
        if self.ready_deadline.is_some_and(|at| Instant::now() >= at) {
            self.stop_stalled_host("worker_start_timeout").await;
        }
        if self.watchdog_stop.is_some()
            || !self.settings.enabled
            || self.paused
            || self.pending.is_some()
            || self.schedule.is_empty()
        {
            return Ok(());
        }
        // Preserve the quiet period across worker retirement and server restarts.
        if (self.integrity_outages > 0 || self.integrity_recheck.is_some())
            && Instant::now() < self.next_start
        {
            return Ok(());
        }
        if self.recovery_retry_at.is_some_and(|at| Instant::now() < at) {
            return Ok(());
        }
        if !self.ensure_host().await {
            return Ok(());
        }
        self.recovery_retry_at = None;
        if !self.ready || Instant::now() < self.next_start {
            return Ok(());
        }
        let now = Instant::now();
        let choice = match self.recheck_room() {
            Some((name, room)) => (room.eligible() <= now).then(|| name.clone()),
            None => next_channel(&self.schedule, now),
        };
        let Some(channel) = choice else {
            return Ok(());
        };
        if !self.prepare_sample(channel.clone()).await? {
            return Ok(());
        }
        let now = self
            .pending
            .as_ref()
            .expect("durably prepared attempt")
            .started;
        self.next_start = now + START_GAP;
        if let Some(schedule) = self.schedule.get_mut(&channel) {
            schedule.last_attempt = Some(now);
            schedule.cadence_due =
                now + Duration::from_secs(cadence(self.settings, schedule.counts).seconds.into());
        }
        let dispatch = self
            .host
            .as_ref()
            .map(|host| host.try_sample(self.job_id, &channel));
        if !matches!(dispatch, Some(Ok(()))) {
            self.failed_dispatch(dispatch.and_then(Result::err)).await?;
        }
        Ok(())
    }

    async fn failed_dispatch(
        &mut self,
        error: Option<community_source::host::CommandError>,
    ) -> Result<(), StoreError> {
        if error == Some(community_source::host::CommandError::Closed) {
            // A crash or received denial may close admission while the durable
            // pending write is awaited. Preserve recovery intent until this
            // exact host's terminal proof is consumed.
            if let Some(report) = self.host.as_ref().map(HostHandle::fault_report) {
                self.record_fault(report).await?;
            }
            self.finish_failure(CommunityFailureCode::HostUnavailable, false)
                .await?;
            self.pause_event("worker_failed").await?;
        } else {
            self.finish_failure(CommunityFailureCode::HostUnavailable, false)
                .await?;
            if error == Some(community_source::host::CommandError::Busy) {
                self.stop_stalled_host("worker_busy").await;
            } else {
                self.service.status.write().await.last_error = Some("host_unavailable");
            }
        }
        Ok(())
    }

    async fn prepare_sample(&mut self, channel: String) -> Result<bool, StoreError> {
        let run_id = match self.run_id {
            Some(id) => id,
            None => {
                let id = self
                    .service
                    .store
                    .begin_community_run(format!("veylurk-{}", env!("CARGO_PKG_VERSION")))
                    .await?;
                self.run_id = Some(id);
                id
            }
        };
        if self.stopping() {
            return Ok(false);
        }
        self.job_id = self.job_id.checked_add(1).ok_or(StoreError::Invalid)?;
        let started_at_utc = store::now();
        let sample_id = self
            .service
            .store
            .begin_community_sample(NewCommunitySample {
                run_id,
                job_id: self.job_id,
                channel: channel.clone(),
                started_at_utc: started_at_utc.clone(),
            })
            .await?;
        let now = Instant::now();
        self.pending = Some(Pending {
            job_id: self.job_id,
            sample_id,
            channel: channel.clone(),
            started: now,
            cancelled: false,
            source_failure: None,
            started_at_utc,
        });
        if self.stopping() {
            self.finish_failure(CommunityFailureCode::HostFailure, true)
                .await?;
            return Ok(false);
        }
        Ok(true)
    }

    async fn events(&mut self) -> Result<(), StoreError> {
        // Native status is bounded, and one outstanding job has one reserved completion slot.
        for _ in 0..8 {
            if let Some(report) = self.host.as_ref().map(HostHandle::fault_report) {
                self.record_fault(report).await?;
            }
            let Some(event) = self.host.as_ref().and_then(|host| host.try_event().ok()) else {
                break;
            };
            self.event(event).await?;
        }
        Ok(())
    }

    async fn record_fault(&mut self, report: FaultReport) -> Result<(), StoreError> {
        // A received source denial outranks infrastructure recovery, even when
        // the coalescing Paused queue or native completion did not survive.
        let barrier = report
            .source_barrier
            .as_ref()
            .map(|barrier| barrier.code)
            .or_else(|| {
                report
                    .primary_failure
                    .as_ref()
                    .filter(|failure| community_source::host::is_source_denial(failure.code))
                    .map(|failure| failure.code)
            });
        if let Some(code) = barrier {
            self.pause_source(code).await?;
        }
        let unknown_worker = report.worker.as_ref().is_some_and(|worker| {
            worker.failure.is_some()
                && !worker_contained(worker)
                && worker.process_id.is_some()
                && worker.started_at_unix_ms.is_some()
        });
        if unknown_worker && !self.quarantine_observed {
            self.quarantine_observed = true;
            let allowed = (!self.paused || self.worker_fault_pending)
                && self.persisted_pause.is_none()
                && self.settings.enabled
                && !self.retiring
                && !self.stopping();
            if allowed {
                // This runtime ticket owns only the cleanup marker it installs.
                // A protected denial or owner control destroys the ticket; an
                // old/ambiguous startup marker can never acquire one.
                self.quarantine_ticket = Some(self.host_generation);
                self.worker_fault_pending = true;
                self.paused = true;
                self.replacement_safe = false;
                {
                    let mut status = self.service.status.write().await;
                    status.cleanup_confirmed = Some(false);
                    status.paused = true;
                    status.last_error = Some("cleanup_unconfirmed");
                    status.worker_recovery = Some(WorkerRecoveryStatus {
                        state: "awaiting_cleanup",
                        attempts: self.worker_failures.saturating_add(1),
                        next_retry_at_utc: None,
                        cleanup_confirmed: false,
                        last_fault: report.clone(),
                    });
                }
                self.service
                    .store
                    .set_community_pause(Some(CommunityPauseReason::CleanupUnconfirmed))
                    .await?;
                self.persisted_pause = Some(CommunityPauseReason::CleanupUnconfirmed);
                self.service.status.write().await.persisted_pause_reason = self.persisted_pause;
            }
            if self.pending.is_none() && !self.retiring {
                self.end_run(CommunityRunEndReason::HostFailure).await?;
            }
        }
        let mut status = self.service.status.write().await;
        if let Some(incoming) = report.primary_failure {
            // A worker can exit after publishing the cause but before completing
            // the sample. Bind that evidence to this job only.
            if let Some(job) = &mut self.pending {
                if incoming.job_id == Some(job.job_id)
                    && community_source::host::is_source_denial(incoming.code)
                {
                    job.source_failure
                        .get_or_insert(failure_code(incoming.code));
                }
            }
            let protected = self
                .persisted_pause
                .is_some_and(|reason| reason != CommunityPauseReason::CleanupUnconfirmed);
            let cleanup = matches!(
                incoming.code,
                "cleanup_unconfirmed" | "controller_cleanup_unconfirmed" | "operator_cancelled"
            );
            let keep_previous = status.primary_failure.as_ref().is_some_and(|previous| {
                cleanup
                    || (protected
                        && (community_source::host::is_source_denial(previous.code)
                            || !community_source::host::is_source_denial(incoming.code)))
            });
            if !keep_previous {
                if incoming.code == "integrity_denied" {
                    if let Some(signal) = incoming.integrity_signal {
                        self.service.store.record_community_integrity_pause(signal);
                    }
                }
                status.primary_failure = Some(incoming);
            }
        }
        if report.cleanup_diagnostics.is_some() {
            status.cleanup_diagnostics = report.cleanup_diagnostics;
        }
        if report.host_termination.is_some() {
            status.host_termination = report.host_termination;
        }
        if report.window_dismissal.is_some() {
            status.window_dismissal = report.window_dismissal;
        }
        if report.worker.is_some() {
            status.worker = report.worker;
        }
        Ok(())
    }

    async fn event(&mut self, event: HostEvent) -> Result<(), StoreError> {
        match event {
            HostEvent::Ready => {
                self.ready_deadline = None;
                self.ready = true;
                if let Some(recovery) = &mut self.service.status.write().await.worker_recovery {
                    if recovery.state == "restarting" {
                        recovery.state = "verifying";
                    }
                }
            }
            HostEvent::LoginShown => {
                self.paused = true;
                let mut status = self.service.status.write().await;
                if status.last_error == Some("sign_in_navigation_failed") {
                    status.last_error = self.persisted_pause.map(|reason| reason.code());
                }
                status.state = "sign_in";
            }
            HostEvent::LoginFailed => self.pause("sign_in_navigation_failed").await,
            HostEvent::Paused { code } => self.pause_event(code).await?,
            HostEvent::SampleCompleted {
                job_id,
                channel,
                outcome,
            } => {
                if !self
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.job_id == job_id && pending.channel == channel)
                {
                    self.pause("job_identity_mismatch").await;
                    if let Some(pending) = &mut self.pending {
                        pending.cancelled = true;
                    }
                    if let Some(host) = &self.host {
                        host.shutdown();
                    }
                    return Ok(());
                }
                // Persist a denial before any terminal/cancelled attempt write.
                // A crash at either later write must still require explicit Resume.
                let infrastructure_failure = outcome
                    .as_ref()
                    .err()
                    .is_some_and(|failure| community_source::host::is_worker_failure(failure.code));
                if let Err(failure) = &outcome {
                    if failure.pauses_community {
                        self.pause_event(failure.code).await?;
                    }
                }
                if self
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.cancelled)
                {
                    self.finish_failure(CommunityFailureCode::HostFailure, true)
                        .await?;
                    if (infrastructure_failure
                        || self.worker_fault_pending
                        || self.quarantine_observed && !self.replacement_safe)
                        && !self.retiring
                    {
                        self.end_run(CommunityRunEndReason::HostFailure).await?;
                    }
                    return Ok(());
                }
                match outcome {
                    Ok(sample) => self.finish_success(sample).await?,
                    Err(failure) => {
                        let expired = self.watchdog_stop == Some("job_timeout")
                            && failure.code == "operator_cancelled"
                            && self.persisted_pause.is_none();
                        self.finish_failure(
                            if expired {
                                CommunityFailureCode::Timeout
                            } else {
                                failure_code(failure.code)
                            },
                            !expired && failure.code == "operator_cancelled",
                        )
                        .await?;
                        if self.persisted_pause.is_none() {
                            self.service.status.write().await.last_error = Some(failure.code);
                        }
                    }
                }
                if (infrastructure_failure
                    || self.worker_fault_pending
                    || self.quarantine_observed && !self.replacement_safe)
                    && !self.retiring
                {
                    self.end_run(CommunityRunEndReason::HostFailure).await?;
                }
            }
            HostEvent::Stopped {
                cleanup_confirmed,
                diagnostics,
            } => {
                if let Some(termination) = &diagnostics.host_termination {
                    self.service
                        .store
                        .record_community_host_termination(termination.clone());
                }
                self.record_fault(diagnostics.clone()).await?;
                self.host = None;
                self.ready_deadline = None;
                let watchdog = self.watchdog_stop.take();
                self.ready = false;
                self.service.status.write().await.cleanup_confirmed = Some(cleanup_confirmed);
                let contained_fault = diagnostics.worker.as_ref().is_some_and(worker_contained);
                let replaceable = contained_fault
                    || diagnostics.worker.as_ref().is_some_and(|worker| {
                        worker.failure == Some(community_source::host::WorkerFailure::NotCreated)
                            && worker.process_id.is_none()
                            && worker.started_at_unix_ms.is_none()
                            && worker.exit_code.is_none()
                            && !worker.worker_tree_exited
                            && !worker.containment_confirmed
                    });
                self.replacement_safe = cleanup_confirmed || replaceable;
                let own_cleanup = self.quarantine_ticket == Some(self.host_generation)
                    && self.persisted_pause == Some(CommunityPauseReason::CleanupUnconfirmed);
                let recovery_generation = self.host_generation;
                let local_exit = diagnostics.host_termination.as_ref().is_some_and(|t| {
                    matches!(
                        t.reason,
                        HostTerminationReason::MessagePumpQuit
                            | HostTerminationReason::MessagePumpError
                            | HostTerminationReason::StartupFailed
                            | HostTerminationReason::NativeHostInterrupted
                    )
                });
                let clean_local_stop = (watchdog.is_some() || local_exit)
                    && cleanup_confirmed
                    && diagnostics.worker.as_ref().is_some_and(|w| {
                        w.worker_tree_exited
                            && w.containment_confirmed
                            && w.exit_code == Some(0)
                            && w.process_id.is_some()
                            && w.started_at_unix_ms.is_some()
                            && w.failure.is_none()
                    });
                let mut recover = (replaceable || clean_local_stop)
                    && (!self.paused || self.worker_fault_pending)
                    && (self.persisted_pause.is_none() || own_cleanup)
                    && self.settings.enabled
                    && !self.retiring
                    && !self.stopping();
                self.worker_fault_pending = false;
                // Persist the cleanup barrier before attempt/run closure can fail.
                if !cleanup_confirmed && !replaceable {
                    self.pause_source("cleanup_unconfirmed").await?;
                }
                self.finish_failure(CommunityFailureCode::HostFailure, false)
                    .await?;
                // An unsolicited terminal ends coverage now. Retirement already
                // owns its explicit boundary and must retain its chosen reason.
                if !self.retiring {
                    self.end_run(CommunityRunEndReason::HostFailure).await?;
                }
                // Storage can yield while a shutdown signal arrives. Recheck
                // the same generation at the final recovery commit boundary.
                recover &= !self.stopping() && recovery_generation == self.host_generation;
                if recover && own_cleanup {
                    recover &= self.quarantine_ticket == Some(recovery_generation);
                    if recover {
                        self.service.store.set_community_pause(None).await?;
                        if self.stopping() {
                            self.service
                                .store
                                .set_community_pause(Some(CommunityPauseReason::CleanupUnconfirmed))
                                .await?;
                            recover = false;
                        } else {
                            self.persisted_pause = None;
                            self.service.status.write().await.persisted_pause_reason = None;
                        }
                    }
                }
                self.quarantine_ticket = None;
                if recover {
                    self.schedule_restart(
                        watchdog.unwrap_or("worker_failed"),
                        Some(diagnostics),
                        cleanup_confirmed,
                    )
                    .await;
                } else if !self.retiring && (cleanup_confirmed || replaceable) {
                    self.pause(
                        self.persisted_pause
                            .map_or("browser_closed", |reason| reason.code()),
                    )
                    .await;
                }
            }
        }
        Ok(())
    }

    async fn finish_success(&mut self, sample: SourceSample) -> Result<(), StoreError> {
        let Some(pending) = self.pending.as_ref() else {
            return Err(StoreError::Invalid);
        };
        let receipt_ms = sample.received_at_unix_ms;
        let site_check_completed = sample.provenance.site_check_completed;
        let received_at_utc = chrono::DateTime::from_timestamp_millis(receipt_ms)
            .map(|at| at.to_rfc3339_opts(SecondsFormat::Millis, true));
        let count = sample.members.len();
        let counts = SampleCounts {
            reported_chatters: sample.reported_chatters,
            viewer_rows: sample.category_counts[5],
        };
        let projection = received_at_utc
            .as_ref()
            .ok_or(StoreError::Invalid)
            .and_then(|at| completion(sample, at.clone()));
        let saved = match projection {
            Ok(projection) => {
                self.service
                    .store
                    .complete_community_sample(pending.sample_id, projection)
                    .await
            }
            Err(error) => Err(error),
        };
        match saved {
            Ok(()) => {}
            Err(StoreError::Invalid | StoreError::NotFound) => {
                self.pause_source("invalid_source_sample").await?;
                self.finish_failure(CommunityFailureCode::InvalidShape, false)
                    .await?;
                if let Some(host) = &self.host {
                    host.cancel();
                }
                return Ok(());
            }
            Err(error) => return Err(error),
        }
        let pending = self.pending.take().ok_or(StoreError::Invalid)?;
        // A Ready pulse is insufficient. Reset only after the verified sample
        // and its complete membership/provenance transaction committed.
        self.worker_failures = 0;
        self.integrity_outages = 0;
        self.integrity_recheck = None;
        self.recovery_retry_at = None;
        self.next_start = self.next_start.max(Instant::now() + START_GAP);
        let mut status = self.service.status.write().await;
        if let Some(recovery) = &mut status.worker_recovery {
            if matches!(recovery.state, "restarting" | "verifying" | "backoff") {
                recovery.state = "recovered";
                recovery.next_retry_at_utc = None;
            }
        }
        status.last_received_at_utc = received_at_utc.clone();
        if site_check_completed {
            status.site_checks_completed = status.site_checks_completed.saturating_add(1);
        }
        status.last_received_channel = Some(pending.channel.clone());
        status.last_returned_accounts = Some(count);
        status.last_error = self.persisted_pause.map(|reason| reason.code());
        if let Some(schedule) = self.schedule.get_mut(&pending.channel) {
            let now = Instant::now();
            // Measure receipts, independently of queueing and SQLite commit latency.
            status.achieved_interval_seconds = schedule
                .last_receipt_ms
                .replace(receipt_ms)
                .and_then(|last| receipt_ms.checked_sub(last))
                .filter(|delta| *delta >= 0)
                .map(|delta| delta as f64 / 1000.0);
            schedule.last_received_at_utc = received_at_utc;
            schedule.achieved_interval_seconds = status.achieved_interval_seconds;
            schedule.counts = Some(counts);
            schedule.last_attempt = Some(pending.started);
            schedule.cadence_due = pending.started
                + Duration::from_secs(cadence(self.settings, schedule.counts).seconds.into());
            schedule.retry_not_before = now;
            schedule.failures = 0;
        }
        Ok(())
    }

    async fn finish_failure(
        &mut self,
        code: CommunityFailureCode,
        cancelled: bool,
    ) -> Result<(), StoreError> {
        let ambiguous = !cancelled && code == CommunityFailureCode::IntegrityUnknown;
        let Some(pending) = self.pending.as_ref() else {
            return Ok(());
        };
        // A backwards wall clock invalidates source timing, but cannot prevent
        // recording a failure or make healthy IRC storage appear unavailable.
        let completed_at_utc = store::now().max(pending.started_at_utc.clone());
        let result = if cancelled {
            CommunityCompletion::Cancelled { completed_at_utc }
        } else {
            CommunityCompletion::Failed {
                completed_at_utc,
                code: if code == CommunityFailureCode::HostFailure {
                    pending.source_failure.unwrap_or(code)
                } else {
                    code
                },
            }
        };
        self.service
            .store
            .complete_community_sample(pending.sample_id, result)
            .await?;
        let pending = self.pending.take().ok_or(StoreError::Invalid)?;
        self.next_start = self.next_start.max(Instant::now() + START_GAP);
        // Only committed neutral errors extend the global recheck timer.
        // The timer never releases a source pause.
        if ambiguous && !self.paused && self.persisted_pause.is_none() {
            let count = self
                .integrity_recheck
                .as_ref()
                .map_or(1, |(_, n)| (n + 1).min(4));
            self.integrity_recheck = Some((pending.channel.clone(), count));
            self.next_start = self
                .next_start
                .max(Instant::now() + integrity_recheck_delay(count));
            self.integrity_outages = 0;
        } else if !cancelled && code == CommunityFailureCode::IntegrityUnavailable {
            self.integrity_recheck = None;
            self.integrity_outages = self.integrity_outages.saturating_add(1).min(4);
            self.next_start = self
                .next_start
                .max(Instant::now() + integrity_outage_delay(self.integrity_outages));
        } else {
            self.integrity_outages = 0;
            self.integrity_recheck = None;
        }
        if let Some(schedule) = self.schedule.get_mut(&pending.channel) {
            schedule.failures = schedule.failures.saturating_add(1);
            let delay = 30u64
                .saturating_mul(1u64 << schedule.failures.min(6))
                .min(1800);
            schedule.retry_not_before = Instant::now() + Duration::from_secs(delay);
        }
        Ok(())
    }

    async fn retire(&mut self, reason: CommunityRunEndReason) -> Result<(), StoreError> {
        self.cancel_recovery().await;
        self.quarantine_ticket = None;
        self.worker_fault_pending = false;
        self.retiring = true;
        self.ready_deadline = None;
        self.watchdog_stop = None;
        if let Some(pending) = &mut self.pending {
            pending.cancelled = true;
        }
        if let Some(host) = &self.host {
            host.shutdown();
        }
        let deadline = Instant::now() + CLEANUP_TIMEOUT;
        while self.host.is_some() && Instant::now() < deadline {
            self.events().await?;
            if self.host.is_some() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
        let cleanup_timed_out = self.host.take().is_some();
        self.finish_retirement(reason, cleanup_timed_out).await
    }

    async fn finish_retirement(
        &mut self,
        reason: CommunityRunEndReason,
        cleanup_timed_out: bool,
    ) -> Result<(), StoreError> {
        if cleanup_timed_out {
            self.service.status.write().await.cleanup_confirmed = Some(false);
            self.pause_source("cleanup_unconfirmed").await?;
        }
        self.ready = false;
        self.finish_failure(CommunityFailureCode::HostFailure, true)
            .await?;
        self.end_run(reason).await?;
        self.retiring = false;
        Ok(())
    }

    async fn end_run(&mut self, reason: CommunityRunEndReason) -> Result<(), StoreError> {
        if let Some(run_id) = self.run_id {
            self.service.store.end_community_run(run_id, reason).await?;
            self.run_id = None;
        }
        Ok(())
    }

    fn stopping(&self) -> bool {
        self.shutdown
            .as_ref()
            .is_some_and(|shutdown| *shutdown.borrow())
    }

    async fn cleanup_blocks_host(&mut self) -> bool {
        self.service.status.read().await.cleanup_confirmed == Some(false) && !self.replacement_safe
    }

    async fn cancel_recovery(&mut self) {
        self.recovery_retry_at = None;
        self.quarantine_ticket = None;
        if let Some(recovery) = &mut self.service.status.write().await.worker_recovery {
            if matches!(
                recovery.state,
                "backoff" | "restarting" | "verifying" | "awaiting_cleanup"
            ) {
                recovery.state = "cancelled";
                recovery.next_retry_at_utc = None;
            }
        }
    }

    async fn pause_event(&mut self, code: &'static str) -> Result<(), StoreError> {
        if community_source::host::is_worker_failure(code) {
            // Await this generation's terminal physical proof. A worker failure
            // (including a fresh cleanup-only status) never grants replacement
            // or creates a source denial without that parent's containment proof.
            let allowed = (!self.paused || self.worker_fault_pending)
                && (self.persisted_pause.is_none()
                    || self.quarantine_ticket == Some(self.host_generation))
                && !self.retiring
                && !self.stopping();
            self.recovery_retry_at = None;
            self.paused = true;
            {
                let mut status = self.service.status.write().await;
                status.last_error = Some(self.persisted_pause.map_or(code, |reason| reason.code()));
                status.paused = true;
                status.state = "paused";
            }
            self.worker_fault_pending = allowed;
            if self.pending.is_none() && !self.retiring {
                self.end_run(CommunityRunEndReason::HostFailure).await?;
            }
            Ok(())
        } else {
            self.pause_source(code).await
        }
    }

    fn recheck_room(&self) -> Option<(&String, &Schedule)> {
        self.schedule
            .get_key_value(&self.integrity_recheck.as_ref()?.0)
    }

    async fn refresh_status(&mut self) {
        let now = Instant::now();
        let next = self.recheck_room().or_else(|| {
            self.schedule
                .iter()
                .min_by_key(|(channel, schedule)| (schedule.eligible(), *channel))
        });
        // With a job still active, the completion barrier cannot expire sooner
        // than thirty seconds from this observation. This is only an estimate.
        let global_floor = if self.pending.is_some() {
            self.next_start.max(now + START_GAP)
        } else {
            self.next_start
        }
        .max(self.recovery_retry_at.unwrap_or(self.next_start));
        let allowed = self.settings.enabled && !self.paused;
        let wall_now = Utc::now();
        let estimate = |due: Instant| {
            let delay = due.max(global_floor).saturating_duration_since(now);
            (wall_now + chrono::Duration::from_std(delay).unwrap_or_default())
                .to_rfc3339_opts(SecondsFormat::Millis, true)
        };
        let mut status = self.service.status.write().await;
        if let Some(recovery) = &mut status.worker_recovery {
            recovery.next_retry_at_utc = self.recovery_retry_at.map(|due| {
                (wall_now
                    + chrono::Duration::from_std(due.saturating_duration_since(now))
                        .unwrap_or_default())
                .to_rfc3339_opts(SecondsFormat::Millis, true)
            });
        }
        status.settings = self.settings;
        status.paused = self.paused;
        status.active_channel = self.pending.as_ref().map(|pending| pending.channel.clone());
        status.selected_channels = self.schedule.len();
        status.delayed_channels = self
            .schedule
            .values()
            .filter(|schedule| {
                schedule.eligible() < now && now.duration_since(schedule.eligible()) >= START_GAP
            })
            .count();
        status.next_channel = next.map(|(channel, _)| channel.clone());
        status.next_due_at_utc = if allowed {
            next.map(|(_, schedule)| estimate(schedule.eligible()))
        } else {
            None
        };
        status.channels = self
            .schedule
            .iter()
            .map(|(channel, schedule)| {
                let decision = cadence(self.settings, schedule.counts);
                ChannelCadenceStatus {
                    channel: channel.clone(),
                    effective_interval_seconds: decision.seconds,
                    cadence_basis: decision.basis,
                    reported_chatters: schedule.counts.and_then(|counts| counts.reported_chatters),
                    viewer_category_rows: schedule.counts.map(|counts| counts.viewer_rows),
                    achieved_interval_seconds: schedule.achieved_interval_seconds,
                    failures: schedule.failures,
                    next_eligible_at_utc: allowed.then(|| estimate(schedule.eligible())),
                    last_received_at_utc: schedule.last_received_at_utc.clone(),
                }
            })
            .collect();
        if status.state != "sign_in" || !self.settings.enabled && self.host.is_none() {
            status.state = if !self.settings.enabled {
                "disabled"
            } else if self.paused {
                if status
                    .worker_recovery
                    .as_ref()
                    .is_some_and(|recovery| recovery.state == "awaiting_cleanup")
                {
                    "recovering"
                } else {
                    "paused"
                }
            } else if self.recovery_retry_at.is_some() || self.watchdog_stop.is_some() {
                "recovering"
            } else if self.pending.is_some() {
                "sampling"
            } else if self.schedule.is_empty() {
                "idle"
            } else if self.integrity_recheck.is_some() && now < self.next_start {
                "integrity_recheck"
            } else if self.integrity_outages > 0 && now < self.next_start {
                "integrity_cooldown"
            } else if !self.ready {
                "starting"
            } else {
                "waiting"
            };
        }
    }
}

fn next_channel(schedule: &BTreeMap<String, Schedule>, now: Instant) -> Option<String> {
    schedule
        .iter()
        .filter(|(_, schedule)| schedule.eligible() <= now)
        .min_by_key(|(channel, schedule)| (schedule.eligible(), *channel))
        .map(|(channel, _)| channel.clone())
}

fn worker_contained(worker: &WorkerDiagnostics) -> bool {
    worker.worker_tree_exited
        && worker.containment_confirmed
        && worker.exit_code.is_some()
        && worker.process_id.is_some()
        && worker.started_at_unix_ms.is_some()
        && worker.failure.is_some()
}

fn completion(
    sample: SourceSample,
    received_at_utc: String,
) -> Result<CommunityCompletion, StoreError> {
    let p = sample.provenance;
    let [broadcasters, staff, moderators, vips, chatbots, viewers]: [u32; 6] = sample
        .category_counts
        .map(u32::try_from)
        .into_iter()
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| StoreError::Invalid)?
        .try_into()
        .map_err(|_| StoreError::Invalid)?;
    let transport = match p.transport {
        "network_response" => CommunityTransport::NetworkResponse,
        "cache_or_service_worker" => CommunityTransport::CacheOrServiceWorker,
        "unknown" => CommunityTransport::Unknown,
        _ => return Err(StoreError::Invalid),
    };
    Ok(CommunityCompletion::Success {
        received_at_utc,
        reported_chatters: sample.reported_chatters,
        members: sample
            .members
            .into_iter()
            .map(|member| CommunityMemberInput {
                account: member.account,
                roles: member.roles.into(),
            })
            .collect(),
        categories: CommunityCategoryCounts {
            broadcasters,
            staff,
            moderators,
            vips,
            chatbots,
            viewers,
        },
        provenance: CommunityProvenance {
            request_after_trigger_verified: p.request_after_trigger_verified,
            request_after_trigger_ms: p.request_after_trigger_ms,
            request_to_response_ms: p.request_to_response_ms,
            request_to_finished_ms: p.request_to_finished_ms,
            finished_minus_response_ms: p.finished_minus_response_ms,
            from_disk_cache: p.from_disk_cache,
            from_service_worker: p.from_service_worker,
            from_prefetch_cache: p.from_prefetch_cache,
            served_from_cache_event: p.served_from_cache_event,
            encoded_bytes: p.encoded_bytes,
            transport,
            server_freshness: CommunityServerFreshness::Unknown,
            http_status: sample.http_status,
        },
    })
}

fn failure_code(code: &str) -> CommunityFailureCode {
    match code {
        "authentication_denied" | "signed_in_ui_lost" => CommunityFailureCode::AuthenticationDenied,
        "integrity_denied" => CommunityFailureCode::IntegrityDenied,
        "integrity_unknown" => CommunityFailureCode::IntegrityUnknown,
        "integrity_unavailable" => CommunityFailureCode::IntegrityUnavailable,
        "challenge_denied" => CommunityFailureCode::ChallengeDenied,
        "rate_limited" => CommunityFailureCode::RateLimited,
        "http_denied" => CommunityFailureCode::HttpDenied,
        "http_error" => CommunityFailureCode::HttpError,
        "request_size_limit" => CommunityFailureCode::RequestSizeLimit,
        "response_size_limit" => CommunityFailureCode::ResponseSizeLimit,
        "request_stream_unavailable" => CommunityFailureCode::RequestStreamUnavailable,
        "response_stream_unavailable" => CommunityFailureCode::ResponseStreamUnavailable,
        "batch_limit" => CommunityFailureCode::BatchLimit,
        "batch_mismatch" => CommunityFailureCode::BatchMismatch,
        "invalid_shape" => CommunityFailureCode::InvalidShape,
        "invalid_json" => CommunityFailureCode::InvalidJson,
        "ambiguous_source" => CommunityFailureCode::AmbiguousSource,
        "source_errors" => CommunityFailureCode::SourceErrors,
        "missing_chatters" => CommunityFailureCode::MissingChatters,
        "member_limit" => CommunityFailureCode::MemberLimit,
        "verified_player_pause_lost" => CommunityFailureCode::PlayerNotPaused,
        "navigation_failed" => CommunityFailureCode::NavigationFailed,
        code if code.contains("timeout") || code.contains("deadline") => {
            CommunityFailureCode::Timeout
        }
        _ => CommunityFailureCode::HostFailure,
    }
}

#[cfg(test)]
#[path = "community_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "community_cadence_tests.rs"]
mod cadence_tests;

fn start_host(options: HostOptions) -> Result<HostHandle, community_source::host::HostError> {
    #[cfg(not(test))]
    {
        HostHandle::spawn(options)
    }
    #[cfg(test)]
    {
        // Coordinator tests never start a browser or access Twitch, even on regression.
        let _ = options;
        Err(community_source::host::HostError::ThreadStartFailed)
    }
}
