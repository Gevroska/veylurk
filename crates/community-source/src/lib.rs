//! Bounded parsing and aggregate evidence. Account payloads use private IPC only.
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

pub mod host;
#[cfg(windows)]
mod native;
pub mod sampling;
mod worker;

/// Private same-executable worker dispatch. Call synchronously before creating
/// an async runtime, opening the database or reading application credentials.
pub fn dispatch_private_worker() -> Option<std::process::ExitCode> {
    worker::dispatch()
}

/// Finite aggregate-only proof adapter, sharing the production parser and host.
#[cfg(windows)]
pub fn run_proof(config: Option<sampling::Config>) {
    native::run(config);
}

pub const REQUEST_CAP: usize = 64 * 1024;
pub const RESPONSE_CAP: usize = 1024 * 1024;
pub const MAX_BATCH: usize = 32;
pub const MAX_SAMPLES: usize = 3;
pub const MAX_MEMBERS: usize = 4096;
pub const CATEGORIES: [&str; 6] = [
    "broadcasters",
    "staff",
    "moderators",
    "vips",
    "chatbots",
    "viewers",
];

pub fn channel_login(input: &str) -> Option<String> {
    let input = input.trim();
    (!input.is_empty()
        && input.len() <= 25
        && input
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_'))
    .then(|| input.to_ascii_lowercase())
}

/// The URI check never retains a query string, credentials, or headers.
pub fn is_source_uri(uri: &str) -> bool {
    uri == "https://gql.twitch.tv/gql" || uri.starts_with("https://gql.twitch.tv/gql?")
}

/// The expected page is fixed before navigation, never inferred from a redirect.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SourcePage {
    #[default]
    FullChannel,
    PopoutChat,
}

impl SourcePage {
    pub fn matches(self, uri: &str, channel: &str) -> bool {
        let Some(channel) = channel_login(channel)
            .filter(|channel| !matches!(channel.as_str(), "login" | "signup" | "settings"))
        else {
            return false;
        };
        let Some(path) = uri.strip_prefix("https://www.twitch.tv/") else {
            return false;
        };
        let path = path.split(['?', '#']).next().unwrap_or("");
        match self {
            Self::FullChannel => path.eq_ignore_ascii_case(&channel),
            Self::PopoutChat => path.eq_ignore_ascii_case(&format!("popout/{channel}/chat")),
        }
    }

    pub fn url(self, channel: &str) -> Option<String> {
        let channel = channel_login(channel)?;
        let url = match self {
            Self::FullChannel => format!("https://www.twitch.tv/{channel}"),
            Self::PopoutChat => format!("https://www.twitch.tv/popout/{channel}/chat?popout="),
        };
        self.matches(&url, &channel).then_some(url)
    }
}

pub fn is_channel_page(uri: &str, channel: &str) -> bool {
    SourcePage::FullChannel.matches(uri, channel) || SourcePage::PopoutChat.matches(uri, channel)
}

pub fn is_popout_page(uri: &str, channel: &str) -> bool {
    SourcePage::PopoutChat.matches(uri, channel)
}

#[derive(Clone, Debug)]
pub struct Selection {
    pub index: usize,
    pub batch_len: usize,
    pub batched: bool,
    pub operation: &'static str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    RequestTooLarge,
    ResponseTooLarge,
    RequestReadFailed,
    ResponseReadFailed,
    InvalidJson,
    BatchLimit,
    AmbiguousSource,
    BatchMismatch,
    HttpDenied,
    HttpError,
    RateLimited,
    IntegrityDenied,
    IntegrityUnknown,
    IntegrityUnavailable,
    AuthenticationDenied,
    ChallengeDenied,
    SourceErrors,
    MissingChatters,
    InvalidShape,
    MemberLimit,
}

impl Failure {
    pub fn code(self) -> &'static str {
        match self {
            Self::RequestTooLarge => "request_size_limit",
            Self::ResponseTooLarge => "response_size_limit",
            Self::RequestReadFailed => "request_stream_unavailable",
            Self::ResponseReadFailed => "response_stream_unavailable",
            Self::InvalidJson => "invalid_json",
            Self::BatchLimit => "batch_limit",
            Self::AmbiguousSource => "ambiguous_source",
            Self::BatchMismatch => "batch_mismatch",
            Self::HttpDenied => "http_denied",
            Self::HttpError => "http_error",
            Self::RateLimited => "rate_limited",
            Self::IntegrityDenied => "integrity_denied",
            Self::IntegrityUnknown => "integrity_unknown",
            Self::IntegrityUnavailable => "integrity_unavailable",
            Self::AuthenticationDenied => "authentication_denied",
            Self::ChallengeDenied => "challenge_denied",
            Self::SourceErrors => "source_errors",
            Self::MissingChatters => "missing_chatters",
            Self::InvalidShape => "invalid_shape",
            Self::MemberLimit => "member_limit",
        }
    }
    pub fn is_denial(self) -> bool {
        matches!(
            self,
            Self::HttpDenied
                | Self::RateLimited
                | Self::IntegrityDenied
                | Self::AuthenticationDenied
                | Self::ChallengeDenied
        )
    }
}

fn bounded_json(bytes: &[u8], cap: usize, size_error: Failure) -> Result<Value, Failure> {
    if bytes.len() > cap {
        return Err(size_error);
    }
    serde_json::from_slice(bytes).map_err(|_| Failure::InvalidJson)
}

/// Select one exact native source operation for the armed channel, without
/// retaining any other operations, variables, or request data.
pub fn select_request(bytes: &[u8], channel: &str) -> Result<Option<Selection>, Failure> {
    let value = bounded_json(bytes, REQUEST_CAP, Failure::RequestTooLarge)?;
    let batched = value.is_array();
    let items: Vec<&Value> = match &value {
        Value::Array(items) => items.iter().collect(),
        Value::Object(_) => vec![&value],
        _ => return Err(Failure::InvalidShape),
    };
    if items.is_empty() || items.len() > MAX_BATCH {
        return Err(Failure::BatchLimit);
    }
    let mut selected = None;
    for (index, item) in items.iter().enumerate() {
        let operation = match item.get("operationName").and_then(Value::as_str) {
            Some("CommunityTab") => "CommunityTab",
            Some("ChatViewers") => "ChatViewers",
            _ => continue,
        };
        let variable = if operation == "CommunityTab" {
            "login"
        } else {
            "channelLogin"
        };
        let login = item
            .pointer(&format!("/variables/{variable}"))
            .and_then(Value::as_str);
        if !login.is_some_and(|login| login.eq_ignore_ascii_case(channel)) {
            continue;
        }
        if selected.is_some() {
            return Err(Failure::AmbiguousSource);
        }
        selected = Some(Selection {
            index,
            batch_len: items.len(),
            batched,
            operation,
        });
    }
    Ok(selected)
}

#[derive(Debug)]
pub struct ParsedSample {
    pub count: u64,
    pub categories: BTreeMap<String, usize>,
    pub accounts: HashSet<String>,
    pub roles: BTreeMap<String, u8>,
}

/// Only structural categories cross the worker boundary. No error payload is kept.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IntegritySignal {
    ExplicitFailure,
    ExplicitDenial,
    Challenge,
    ErrorCode,
    Message,
    OtherField,
}

fn integrity_signal(error: &Value) -> IntegritySignal {
    let code = error
        .pointer("/extensions/code")
        .or_else(|| error.get("code"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if [code, message].iter().any(|value| {
        matches!(
            normalize_integrity(value).as_str(),
            "integrityfailed"
                | "integrity_failed"
                | "integritycheckfailed"
                | "integrity_check_failed"
                | "failed_integrity_check"
        )
    }) {
        IntegritySignal::ExplicitFailure
    } else if [code, message].iter().any(|s| {
        matches!(
            normalize_integrity(s).as_str(),
            "integrity_denied"
                | "integrity_required"
                | "integrity_check_denied"
                | "integritydenied"
                | "integrityrequired"
                | "integritycheckdenied"
        )
    }) {
        IntegritySignal::ExplicitDenial
    } else if code.to_ascii_lowercase().contains("integrity") {
        IntegritySignal::ErrorCode
    } else if message.to_ascii_lowercase().contains("integrity") {
        IntegritySignal::Message
    } else {
        IntegritySignal::OtherField
    }
}

fn normalize_integrity(text: &str) -> String {
    text.trim()
        .trim_end_matches('.')
        .to_ascii_lowercase()
        .replace([' ', '-'], "_")
}

fn integrity_outage(text: &str) -> bool {
    matches!(
        text,
        "integrity_service_unavailable"
            | "integrity_temporarily_unavailable"
            | "integrity_service_temporarily_unavailable"
            | "integrity_check_temporarily_unavailable"
    )
}

// A mention of integrity alone gives no permission to retry. Accept only a
// single, explicitly temporary service error or an affirmative retry flag.
// Unknown fields in the error metadata may carry a challenge or retry policy.
fn temporary_integrity_error(error: &Value) -> bool {
    let Some(fields) = error.as_object() else {
        return false;
    };
    if fields.keys().any(|key| {
        !matches!(
            key.as_str(),
            "message" | "extensions" | "locations" | "path" | "code"
        )
    }) {
        return false;
    }
    let empty = serde_json::Map::new();
    let ext = match fields.get("extensions") {
        None => &empty,
        Some(Value::Object(ext)) => ext,
        _ => return false,
    };
    if ext
        .keys()
        .any(|key| !matches!(key.as_str(), "code" | "retryable" | "status" | "httpStatus"))
        || ext
            .get("retryable")
            .is_some_and(|v| v.as_bool() != Some(true))
        || ["status", "httpStatus"]
            .iter()
            .any(|key| ext.get(*key).is_some_and(|v| v.as_u64() != Some(503)))
    {
        return false;
    }
    let Some(raw) = ext
        .get("code")
        .or_else(|| error.get("code"))
        .and_then(Value::as_str)
    else {
        return !ext.contains_key("code")
            && !fields.contains_key("code")
            && fields
                .get("message")
                .and_then(Value::as_str)
                .is_some_and(|s| integrity_outage(&normalize_integrity(s)));
    };
    let code = normalize_integrity(raw);
    if fields.get("code").is_some_and(|v| v.as_str() != Some(raw))
        || fields.get("message").is_some_and(|v| !v.is_string())
    {
        return false;
    }
    let message = normalize_integrity(
        error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    );
    let retryable = ext.get("retryable").and_then(Value::as_bool) == Some(true);
    let temporary = integrity_outage(&code)
        || (code == "service_unavailable" && integrity_outage(&message))
        || (retryable
            && matches!(
                code.as_str(),
                "integrity_denied" | "integrity_error" | "integrity"
            ));
    temporary
        && (message.is_empty()
            || integrity_outage(&message)
            || matches!(
                message.as_str(),
                "service_unavailable" | "temporarily_unavailable" | "please_try_again_later"
            ))
}

// Only neutral error labels qualify. An actual refusal, a failed check,
// instructions from the service or ambiguous extra fields stay protected.
fn unclassified_integrity_error(error: &Value) -> bool {
    integrity_labels_match(error, false)
}

fn integrity_labels_match(error: &Value, site_check: bool) -> bool {
    let Some(fields) = error.as_object() else {
        return false;
    };
    if fields.keys().any(|key| {
        !matches!(
            key.as_str(),
            "extensions" | "code" | "message" | "path" | "locations"
        )
    }) {
        return false;
    }
    let nested = match fields.get("extensions") {
        Some(Value::Object(ext)) if ext.keys().all(|key| key == "code") => ext.get("code"),
        None => None,
        _ => return false,
    };
    // Every supplied label must match. A failed check is only an intermediate
    // result when the same operation also requests a first-party site check.
    let labels = [nested, fields.get("code"), fields.get("message")];
    labels.iter().any(Option::is_some)
        && labels.into_iter().flatten().all(|value| {
            value.as_str().is_some_and(|s| {
                let normalized = normalize_integrity(s);
                let label = normalized.as_str();
                matches!(
                    label,
                    "integrity"
                        | "integrity_error"
                        | "integrityerror"
                        | "integrity_check_error"
                        | "integritycheckerror"
                        | "unknown_integrity_error"
                        | "unknownintegrityerror"
                ) || (site_check
                    && matches!(
                        label,
                        "integritycheckfailed"
                            | "integrity_check_failed"
                            | "failed_integrity_check"
                    ))
            })
        })
}

fn rate_limit_signal(error: &Value) -> bool {
    let text = error.to_string().to_ascii_lowercase();
    text.contains("rate_limit")
        || text.contains("ratelimitexceeded")
        || text.contains("toomanyrequests")
        || text.contains("too_many_requests")
        || text.contains("too many requests")
        || text.contains("rate limit")
        || ["/extensions/status", "/extensions/httpStatus"]
            .iter()
            .any(|key| error.pointer(key).and_then(Value::as_u64) == Some(429))
}

fn source_error(errors: &[Value], signal: &mut Option<IntegritySignal>) -> Failure {
    if errors.iter().any(rate_limit_signal) {
        return Failure::RateLimited;
    }
    if let [error] = errors {
        if temporary_integrity_error(error) {
            return Failure::IntegrityUnavailable;
        }
        if unclassified_integrity_error(error) {
            *signal = Some(integrity_signal(error));
            return Failure::IntegrityUnknown;
        }
    }
    for error in errors {
        let text = error.to_string().to_ascii_lowercase();
        if text.contains("integrity") {
            *signal = Some(integrity_signal(error));
            return Failure::IntegrityDenied;
        }
        if [
            "captcha",
            "challenge",
            "verification",
            "access denied",
            "forbidden",
        ]
        .iter()
        .any(|x| text.contains(x))
        {
            return Failure::ChallengeDenied;
        }
        if [
            "unauthorized",
            "unauthenticated",
            "authentication",
            "login required",
            "not authenticated",
            "invalid oauth",
        ]
        .iter()
        .any(|x| text.contains(x))
        {
            return Failure::AuthenticationDenied;
        }
    }
    Failure::SourceErrors
}

pub fn parse_response(
    bytes: &[u8],
    selection: &Selection,
    status: u16,
) -> Result<ParsedSample, Failure> {
    parse_response_detail(bytes, selection, status, &mut None)
}

// An envelope check may be an intermediate step in Twitch's own UI.
// Never wait through an independent refusal, rate limit or additional task.
fn isolated_site_check(item: &Value) -> bool {
    let Some(errors) = item.get("errors") else {
        return true;
    };
    let Some(errors) = errors.as_array() else {
        return false;
    };
    let [error] = errors.as_slice() else {
        return errors.is_empty();
    };
    integrity_labels_match(error, true)
}

fn parse_response_detail(
    bytes: &[u8],
    selection: &Selection,
    status: u16,
    signal: &mut Option<IntegritySignal>,
) -> Result<ParsedSample, Failure> {
    *signal = None;
    if status == 429 {
        return Err(Failure::RateLimited);
    }
    if matches!(status, 401 | 403) {
        return Err(Failure::HttpDenied);
    }
    if status != 200 {
        return Err(Failure::HttpError);
    }
    let value = bounded_json(bytes, RESPONSE_CAP, Failure::ResponseTooLarge)?;
    let item = if selection.batched {
        let items = value.as_array().ok_or(Failure::BatchMismatch)?;
        if items.len() != selection.batch_len {
            return Err(Failure::BatchMismatch);
        }
        items.get(selection.index).ok_or(Failure::BatchMismatch)?
    } else {
        if !value.is_object() {
            return Err(Failure::BatchMismatch);
        }
        &value
    };
    // A GraphQL envelope can carry a challenge separately from its errors.
    // Inspect only the correlated operation and retain no challenge payload.
    if let Some(challenge) = item
        .pointer("/extensions/challenge")
        .filter(|v| !v.is_null())
    {
        if challenge
            .get("type")
            .and_then(Value::as_str)
            .is_some_and(|s| s.eq_ignore_ascii_case("integrity"))
        {
            if item
                .get("errors")
                .and_then(Value::as_array)
                .is_some_and(|errors| errors.iter().any(rate_limit_signal))
            {
                return Err(Failure::RateLimited);
            }
            *signal = Some(if isolated_site_check(item) {
                IntegritySignal::Challenge
            } else {
                IntegritySignal::ExplicitDenial
            });
            return Err(Failure::IntegrityDenied);
        }
        return Err(Failure::ChallengeDenied);
    }
    if let Some(errors) = item.get("errors") {
        let errors = errors.as_array().ok_or(Failure::InvalidShape)?;
        if !errors.is_empty() {
            return Err(source_error(errors, signal));
        }
    }
    let chatters = item
        .pointer("/data/user/channel/chatters")
        .or_else(|| item.pointer("/data/channel/chatters"))
        .filter(|v| v.is_object())
        .ok_or(Failure::MissingChatters)?;
    let count = chatters
        .get("count")
        .and_then(Value::as_u64)
        .ok_or(Failure::InvalidShape)?;
    let mut categories = BTreeMap::new();
    let mut accounts = HashSet::new();
    let mut roles = BTreeMap::new();
    let mut rows = 0usize;
    for (role_index, category) in CATEGORIES.into_iter().enumerate() {
        let entries = chatters
            .get(category)
            .and_then(Value::as_array)
            .ok_or(Failure::InvalidShape)?;
        rows = rows
            .checked_add(entries.len())
            .ok_or(Failure::MemberLimit)?;
        if rows > MAX_MEMBERS {
            return Err(Failure::MemberLimit);
        }
        categories.insert(category.to_owned(), entries.len());
        for entry in entries {
            let login = entry
                .get("login")
                .and_then(Value::as_str)
                .and_then(channel_login)
                .ok_or(Failure::InvalidShape)?;
            *roles.entry(login.clone()).or_insert(0) |= 1u8 << role_index;
            accounts.insert(login);
        }
    }
    Ok(ParsedSample {
        count,
        categories,
        accounts,
        roles,
    })
}

#[derive(Debug, Serialize)]
pub struct SampleEvidence {
    pub sequence: usize,
    pub observed_unix_seconds: u64,
    pub operation: &'static str,
    pub http_status: u16,
    pub source_error_count: usize,
    pub count: u64,
    pub categories: BTreeMap<String, usize>,
    pub unique_accounts: usize,
    pub overlap_with_previous: Option<usize>,
    pub union_accounts: usize,
    pub provenance: Option<sampling::Provenance>,
}

#[derive(Debug, Serialize)]
pub struct BrowserDiagnostics {
    pub requested_target: &'static str,
    pub native_action_count: u64,
    pub navigation_started_count: u64,
    pub navigation_completed_count: u64,
    pub last_navigation_id: Option<u64>,
    pub last_navigation_success: Option<bool>,
    pub last_web_error_status: Option<i32>,
    pub document_loaded_count: u64,
    pub process_failure_kind: Option<i32>,
}

impl Default for BrowserDiagnostics {
    fn default() -> Self {
        Self {
            requested_target: "none",
            native_action_count: 0,
            navigation_started_count: 0,
            navigation_completed_count: 0,
            last_navigation_id: None,
            last_navigation_success: None,
            last_web_error_status: None,
            document_loaded_count: 0,
            process_failure_kind: None,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Evidence {
    pub schema_version: u8,
    pub source: &'static str,
    pub source_mode: SourcePage,
    pub phase: &'static str,
    pub status: &'static str,
    pub channel: Option<String>,
    pub source_proven_in_this_run: bool,
    pub sample_count: usize,
    pub manual_attempt_count: usize,
    pub source_errors: Vec<&'static str>,
    pub browser_cleanup: &'static str,
    pub samples: Vec<SampleEvidence>,
    pub browser_diagnostics: BrowserDiagnostics,
    pub autonomous: Option<sampling::RunEvidence>,
    pub native_timing_failure: Option<sampling::TimingFailure>,
    #[serde(skip)]
    previous: HashSet<String>,
    #[serde(skip)]
    union: HashSet<String>,
}

impl Default for Evidence {
    fn default() -> Self {
        Self {
            schema_version: 1,
            source: "native_twitch_community_webview2",
            source_mode: SourcePage::FullChannel,
            phase: "starting",
            status: "source_unproved",
            channel: None,
            source_proven_in_this_run: false,
            sample_count: 0,
            manual_attempt_count: 0,
            source_errors: Vec::new(),
            browser_cleanup: "not_started",
            samples: Vec::new(),
            browser_diagnostics: BrowserDiagnostics::default(),
            autonomous: None,
            native_timing_failure: None,
            previous: HashSet::new(),
            union: HashSet::new(),
        }
    }
}

impl Evidence {
    pub fn add(&mut self, parsed: ParsedSample, selection: &Selection, timestamp: u64) -> bool {
        if self.samples.len() >= MAX_SAMPLES {
            return false;
        }
        let overlap = (!self.samples.is_empty())
            .then(|| self.previous.intersection(&parsed.accounts).count());
        self.union.extend(parsed.accounts.iter().cloned());
        self.samples.push(SampleEvidence {
            sequence: self.samples.len() + 1,
            observed_unix_seconds: timestamp,
            operation: selection.operation,
            http_status: 200,
            source_error_count: 0,
            count: parsed.count,
            categories: parsed.categories,
            unique_accounts: parsed.accounts.len(),
            overlap_with_previous: overlap,
            union_accounts: self.union.len(),
            provenance: None,
        });
        self.previous = parsed.accounts;
        self.sample_count = self.samples.len();
        self.source_proven_in_this_run = true;
        self.phase = "sample_complete";
        self.status = "native_source_observed";
        true
    }

    pub fn failure(&mut self, failure: Failure) {
        self.phase = if failure.is_denial() {
            "denied"
        } else {
            "sample_failed"
        };
        self.status = failure.code();
        if self.source_errors.len() < 8 {
            self.source_errors.push(failure.code());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request() -> Selection {
        select_request(br#"[{"operationName":"Ignored","variables":{}},{"operationName":"CommunityTab","variables":{"login":"Kamet0"}}]"#, "kamet0").unwrap().unwrap()
    }
    fn response(logins: &[&str]) -> Vec<u8> {
        serde_json::to_vec(
            &json!([{"data":{}}, {"data":{"user":{"channel":{"chatters":{
                "count":67524, "broadcasters":[{"login":"Kamet0"}], "staff":[],
                "moderators":[{"login":"Bot_One"}], "vips":[], "chatbots":[{"login":"bot_one"}],
                "viewers":logins.iter().map(|login| json!({"login":login})).collect::<Vec<_>>()
            }}}}}]),
        )
        .unwrap()
    }

    #[test]
    fn selects_case_insensitive_channel_and_exact_operation() {
        let selected = request();
        assert_eq!(selected.index, 1);
        assert_eq!(selected.operation, "CommunityTab");
        assert!(select_request(
            br#"{"operationName":"CommunityTab","variables":{"login":"other"}}"#,
            "kamet0"
        )
        .unwrap()
        .is_none());
        assert!(select_request(
            br#"{"operationName":"CommunityTabExtra","variables":{"login":"kamet0"}}"#,
            "kamet0"
        )
        .unwrap()
        .is_none());
        assert!(select_request(br#"[{"operationName":"CommunityTab","variables":{"login":"kamet0"}},{"operationName":"ChatViewers","variables":{"channelLogin":"KAMET0"}}]"#, "kamet0").is_err());
    }

    #[test]
    fn preserves_categories_and_deduplicates_role_overlap() {
        let parsed = parse_response(
            &response(&["Viewer_One", "VIEWER_ONE", "viewer_two"]),
            &request(),
            200,
        )
        .unwrap();
        assert_eq!(parsed.count, 67524);
        assert_eq!(parsed.categories["viewers"], 3);
        assert_eq!(parsed.accounts.len(), 4);
        assert!(parsed.accounts.contains("viewer_one"));
        assert_eq!(parsed.roles["bot_one"], (1 << 2) | (1 << 4));
        assert_eq!(parsed.roles["viewer_one"], 1 << 5);
    }

    #[test]
    fn aggregate_json_contains_no_accounts_or_raw_errors() {
        let selected = request();
        let mut evidence = Evidence::default();
        evidence.add(
            parse_response(&response(&["secret_viewer_one"]), &selected, 200).unwrap(),
            &selected,
            1,
        );
        evidence.add(
            parse_response(&response(&["secret_viewer_two"]), &selected, 200).unwrap(),
            &selected,
            31,
        );
        assert_eq!(evidence.samples[1].overlap_with_previous, Some(2));
        assert_eq!(evidence.samples[1].union_accounts, 4);
        let output = serde_json::to_string(&evidence).unwrap();
        assert!(!output.contains("secret_viewer"));
        assert!(!output.contains("bot_one"));
        assert!(!output.contains("Kamet0"));
        assert_eq!(evidence.samples[1].source_error_count, 0);
    }

    #[test]
    fn only_isolated_integrity_checks_can_wait_for_the_site() {
        let parse = |errors: Value| {
            let body = serde_json::to_vec(&json!([{}, {
                "extensions":{"challenge":{"type":"integrity"}}, "errors":errors
            }]))
            .unwrap();
            let mut signal = None;
            let failure = parse_response_detail(&body, &request(), 200, &mut signal).unwrap_err();
            assert!(failure.is_denial());
            (failure, signal)
        };
        let check = json!({"message":"failed integrity check", "extensions":{"code":"IntegrityCheckFailed"}});
        assert_eq!(
            parse(json!([check])),
            (Failure::IntegrityDenied, Some(IntegritySignal::Challenge))
        );
        assert_eq!(
            parse(json!([check, {"message":"rate limit"}])),
            (Failure::RateLimited, None)
        );
        for errors in [
            json!([check, {"message":"Access denied"}]),
            json!([{"message":"Verify you are human"}]),
            json!([{"extensions":{"code":"IntegrityCheckFailed","retryable":false}}]),
            json!([{"extensions":{"code":"IntegrityDenied"}}]),
            json!([{"message":"Unauthorized","extensions":{"code":"IntegrityCheckFailed"}}]),
            json!({"code":"IntegrityCheckFailed"}),
        ] {
            assert_eq!(
                parse(errors),
                (
                    Failure::IntegrityDenied,
                    Some(IntegritySignal::ExplicitDenial)
                )
            );
        }
    }

    #[test]
    fn envelope_challenges_override_neutral_errors_only_on_the_selected_operation() {
        let challenge = json!({"extensions":{"challenge":{"type":"integrity"}},
            "errors":[{"message":"Integrity error."}]});
        let mut signal = None;
        let selected = serde_json::to_vec(&json!([{}, challenge])).unwrap();
        assert_eq!(
            parse_response_detail(&selected, &request(), 200, &mut signal).unwrap_err(),
            Failure::IntegrityDenied
        );
        assert_eq!(signal, Some(IntegritySignal::Challenge));
        let other =
            serde_json::to_vec(&json!([challenge,{"errors":[{"message":"Integrity error."}]}]))
                .unwrap();
        assert_eq!(
            parse_response(&other, &request(), 200).unwrap_err(),
            Failure::IntegrityUnknown
        );
    }

    #[test]
    fn integrity_diagnostics_preserve_denials_without_response_text() {
        for (error, expected) in [
            (
                json!({"message":"IntegrityFailed"}),
                IntegritySignal::ExplicitFailure,
            ),
            (
                json!({"extensions":{"code":"IntegrityCheckFailed"}}),
                IntegritySignal::ExplicitFailure,
            ),
            (
                json!({"message":"failed integrity check"}),
                IntegritySignal::ExplicitFailure,
            ),
            (
                json!({"extensions":{"code":"integrity_required"}}),
                IntegritySignal::ExplicitDenial,
            ),
            (
                json!({"extensions":{"code":"unknown_integrity_marker"}}),
                IntegritySignal::ErrorCode,
            ),
            (
                json!({"message":"integrity private marker"}),
                IntegritySignal::Message,
            ),
            (json!({"path":["integrity"]}), IntegritySignal::OtherField),
            (
                json!({"extensions":{"code":"integrity_denied"}}),
                IntegritySignal::ExplicitDenial,
            ),
        ] {
            let body = serde_json::to_vec(&json!([{}, {"errors":[error]}])).unwrap();
            let mut signal = None;
            let failure = parse_response_detail(&body, &request(), 200, &mut signal).unwrap_err();
            assert_eq!(failure, Failure::IntegrityDenied);
            assert!(failure.is_denial());
            assert_eq!(signal, Some(expected));
            assert!(!serde_json::to_string(&signal).unwrap().contains("private"));
            assert!(parse_response_detail(&body, &request(), 403, &mut signal).is_err());
            assert_eq!(signal, None);
        }
    }

    #[test]
    fn ambiguous_integrity_codes_are_distinct_from_refusals_and_rate_limits() {
        let parse = |errors: Value, status| {
            let body = serde_json::to_vec(&json!([{}, {"errors":errors}])).unwrap();
            parse_response(&body, &request(), status).unwrap_err()
        };
        let generic = json!({"extensions":{"code":"INTEGRITY_ERROR"}});
        for code in ["TooManyRequests", "RateLimitExceeded"] {
            assert_eq!(
                parse(json!([{"extensions":{"code":code}}]), 200),
                Failure::RateLimited
            );
        }
        assert_eq!(parse(json!([generic]), 200), Failure::IntegrityUnknown);
        for error in [
            json!({"message":"Integrity error."}),
            json!({"message":"Integrity check error", "extensions":{}}),
            json!({"code":"INTEGRITY_ERROR","extensions":{"code":"integrity_error"}}),
            json!({"extensions":{"code":"IntegrityError"}}),
            json!({"message":"Integrity check error","extensions":{"code":"IntegrityCheckError"}}),
            json!({"code":"UnknownIntegrityError"}),
        ] {
            assert_eq!(parse(json!([error]), 200), Failure::IntegrityUnknown);
        }
        assert_eq!(parse(json!([generic]), 429), Failure::RateLimited);
        assert_eq!(
            parse(json!([generic,{"message":"Too many requests"}]), 200),
            Failure::RateLimited
        );
        assert_eq!(
            parse(
                json!([{"extensions":{"code":"integrity","status":429}}]),
                200
            ),
            Failure::RateLimited
        );
        for error in [
            json!({"extensions":{"code":"integrity_error","retryable":false}}),
            json!({"extensions":{"code":"integrity_error","status":403}}),
            json!({"message":"Integrity error.", "extensions":{"retryable":false}}),
            json!({"message":"Integrity error.", "code":"INTEGRITY_FAILED"}),
            json!({"message":"Integrity service unavailable.", "extensions":{"code":null}}),
            json!({"extensions":{"code":"integrity_error"},"message":"Access denied"}),
            json!({"extensions":{"code":"integrity_error"},"message":"Integrity check failed"}),
            json!({"extensions":{"code":"integrity_denied"}}),
            json!({"extensions":{"code":"integrity_required"}}),
        ] {
            assert!(parse(json!([error]), 200).is_denial());
        }
        assert!(parse(json!([generic, {"message":"captcha"}]), 200).is_denial());
    }

    #[test]
    fn explicit_integrity_outages_preserve_all_hard_denials() {
        let parse = |errors: Value, status| {
            let body = serde_json::to_vec(&json!([{}, {"errors":errors}])).unwrap();
            parse_response(&body, &request(), status).unwrap_err()
        };
        let retry = json!({"extensions":{"code":"integrity_denied","retryable":true}});
        for error in [
            json!({"message":"Integrity service temporarily unavailable."}),
            json!({"code":"INTEGRITY_SERVICE_UNAVAILABLE"}),
            json!({"message":"Integrity check temporarily unavailable", "extensions":{"status":503}}),
        ] {
            assert_eq!(parse(json!([error]), 200), Failure::IntegrityUnavailable);
        }
        let outage = json!({"message":"Integrity service temporarily unavailable.", "extensions":{"code":"SERVICE_UNAVAILABLE","status":503}});
        for error in [&retry, &outage] {
            let failure = parse(json!([error]), 200);
            assert_eq!(failure, Failure::IntegrityUnavailable);
            assert!(!failure.is_denial());
            for status in [401, 403, 429] {
                assert!(parse(json!([error]), status).is_denial());
            }
        }
        for error in [
            json!({"extensions":{"code":"integrity_denied"}}),
            json!({"extensions":{"code":"integrity_denied","retryable":"true"}}),
            json!({"extensions":{"code":"integrity_failed","retryable":true}}),
            json!({"extensions":{"code":"integrity_service_unavailable","retryable":false}}),
            json!({"extensions":{"code":"integrity_service_unavailable","status":403}}),
            json!({"extensions":{"code":"integrity_service_unavailable","challenge":true}}),
            json!({"extensions":{"code":"integrity_service_unavailable"},"message":"Login required"}),
            json!({"message":"IntegrityFailed","extensions":{"code":"integrity_denied","retryable":true}}),
            json!({"path":["integrity"],"extensions":{"code":"SERVICE_UNAVAILABLE"}}),
        ] {
            assert_eq!(parse(json!([error]), 200), Failure::IntegrityDenied);
        }
        assert!(parse(json!([outage,{"message":"captcha"}]), 200).is_denial());
    }

    #[test]
    fn classifies_denials_without_returning_the_error_text() {
        for (message, expected) in [
            ("IntegrityFailed with secret", Failure::IntegrityDenied),
            ("unauthenticated secret", Failure::AuthenticationDenied),
            ("captcha secret", Failure::ChallengeDenied),
        ] {
            let body = serde_json::to_vec(&json!([{}, {"errors":[{"message":message}]}])).unwrap();
            assert_eq!(
                parse_response(&body, &request(), 200).unwrap_err(),
                expected
            );
            assert!(expected.is_denial());
        }
        assert_eq!(
            parse_response(b"not JSON", &request(), 403).unwrap_err(),
            Failure::HttpDenied
        );
    }

    #[test]
    fn rejects_oversized_malformed_and_mismatched_data() {
        assert_eq!(
            select_request(&vec![b' '; REQUEST_CAP + 1], "kamet0").unwrap_err(),
            Failure::RequestTooLarge
        );
        assert_eq!(
            parse_response(&vec![b' '; RESPONSE_CAP + 1], &request(), 200).unwrap_err(),
            Failure::ResponseTooLarge
        );
        assert_eq!(
            parse_response(b"[{}]", &request(), 200).unwrap_err(),
            Failure::BatchMismatch
        );
        assert_eq!(
            parse_response(b"[{}, {\"data\":{}}]", &request(), 200).unwrap_err(),
            Failure::MissingChatters
        );
        let mut malformed: Value = serde_json::from_slice(&response(&["invalid login"])).unwrap();
        assert_eq!(
            parse_response(&serde_json::to_vec(&malformed).unwrap(), &request(), 200).unwrap_err(),
            Failure::InvalidShape
        );
        malformed[1]["data"]["user"]["channel"]["chatters"]["viewers"] = Value::Null;
        assert_eq!(
            parse_response(&serde_json::to_vec(&malformed).unwrap(), &request(), 200).unwrap_err(),
            Failure::InvalidShape
        );
    }

    #[test]
    fn excessive_role_members_and_native_rate_limits_fail_closed() {
        let body = response(&vec!["viewer"; MAX_MEMBERS + 1]);
        assert_eq!(
            parse_response(&body, &request(), 200).unwrap_err(),
            Failure::MemberLimit
        );
        let body = br#"[{}, {"errors":[{"extensions":{"code":"TOO_MANY_REQUESTS"}}]}]"#;
        assert_eq!(
            parse_response(body, &request(), 200).unwrap_err(),
            Failure::RateLimited
        );
        assert!(Failure::RateLimited.is_denial());
    }

    #[test]
    fn legacy_unbatched_shape_and_three_sample_bound() {
        let selected = select_request(
            br#"{"operationName":"ChatViewers","variables":{"channelLogin":"KaMeT0"}}"#,
            "kamet0",
        )
        .unwrap()
        .unwrap();
        let original: Value = serde_json::from_slice(&response(&["viewer"])).unwrap();
        let bytes = serde_json::to_vec(&json!({"data":{"channel":{"chatters":original[1]["data"]["user"]["channel"]["chatters"]}}})).unwrap();
        let mut evidence = Evidence::default();
        for timestamp in [1, 31, 61] {
            assert!(evidence.add(
                parse_response(&bytes, &selected, 200).unwrap(),
                &selected,
                timestamp
            ));
        }
        assert!(!evidence.add(
            parse_response(&bytes, &selected, 200).unwrap(),
            &selected,
            91
        ));
        assert_eq!(evidence.sample_count, 3);
    }

    #[test]
    fn strict_source_and_page_boundaries() {
        assert!(channel_login(" KaMeT0 ").is_some());
        for invalid in [
            "",
            "évil",
            "../login",
            "name?token=secret",
            "a b",
            "aaaaaaaaaaaaaaaaaaaaaaaaaa",
        ] {
            assert!(channel_login(invalid).is_none());
        }
        assert!(is_source_uri("https://gql.twitch.tv/gql"));
        assert!(!is_source_uri("https://gql.twitch.tv.evil/gql"));
        assert!(is_channel_page("https://www.twitch.tv/KaMeT0", "kamet0"));
        assert!(!is_channel_page("https://www.twitch.tv/login", "login"));
        assert!(!is_channel_page("https://www.twitch.tv/other", "kamet0"));
    }

    #[test]
    fn source_mode_canonicalizes_channel_but_never_accepts_another_route_or_origin() {
        assert_eq!(
            SourcePage::PopoutChat.url("KaMeT0").as_deref(),
            Some("https://www.twitch.tv/popout/kamet0/chat?popout=")
        );
        for page in [SourcePage::FullChannel, SourcePage::PopoutChat] {
            assert!(page.matches(&page.url("kamet0").unwrap(), "KaMeT0"));
            let other = if page == SourcePage::FullChannel {
                SourcePage::PopoutChat
            } else {
                SourcePage::FullChannel
            };
            assert!(!page.matches(&other.url("kamet0").unwrap(), "kamet0"));
            for wrong in [
                "http://www.twitch.tv/kamet0",
                "https://www.twitch.tv.evil.example/kamet0",
                "https://www.twitch.tv@evil.example/kamet0",
                "https://www.twitch.tv/kamet0/",
                "https://www.twitch.tv/popout/other/chat",
            ] {
                assert!(!page.matches(wrong, "kamet0"));
            }
            assert!(page.url("login").is_none());
            assert!(page.url("invalid/channel").is_none());
        }
    }
}
