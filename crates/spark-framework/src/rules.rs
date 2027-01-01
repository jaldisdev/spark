//
// This source file is part of the Spark open source project.
//
// Copyright (c) 2026-present Jaldis B.V.
//
// Licensed under the MIT OR Apache-2.0 license (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://opensource.org/licenses/MIT
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//

//! Redirects, rewrites and response headers from `spark.config.ts`.
//!
//! Sources use the route syntax and the application's converters
//! (`/blog/[id:int]`). A destination names what the source captured as
//! `[id]` or `[...rest]`, as well as named groups (`(?<name>…)`) of `has`
//! values, and the keys of `has` conditions without a value.

use percent_encoding::{AsciiSet, CONTROLS, percent_decode_str, utf8_percent_encode};
use regex::Regex;
use spark_router::{Converters, RouteDefinition, RouteMatch, RouteTable, parse};

use crate::config::{AppConfig, Condition, HeaderRule, Redirect, Rewrite};

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("spark.config: {setting}: {reason}")]
pub struct RuleError {
    pub setting: String,
    pub reason: String,
}

fn rule_error(setting: &str, reason: impl Into<String>) -> RuleError {
    RuleError {
        setting: setting.to_owned(),
        reason: reason.into(),
    }
}

/// What the rules may look at in a request.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Facts {
    /// The path as sent, still percent-encoded.
    pub path: String,
    /// The query string without `?`, when there is one.
    pub query: Option<String>,
    /// The host without its port.
    pub host: Option<String>,
    /// Header names in lower case, each with all its values joined by `, `.
    pub headers: Vec<(String, String)>,
}

impl Facts {
    pub fn of(request: &http::Request<impl Sized>) -> Self {
        let mut headers: Vec<(String, String)> = Vec::new();
        for (name, value) in request.headers() {
            let Ok(value) = value.to_str() else { continue };
            match headers
                .iter_mut()
                .find(|(existing, _)| existing == name.as_str())
            {
                Some((_, joined)) => {
                    // Cookies are the one header joined with `; ` (RFC 6265).
                    joined.push_str(if name == http::header::COOKIE {
                        "; "
                    } else {
                        ", "
                    });
                    joined.push_str(value);
                }
                None => headers.push((name.as_str().to_owned(), value.to_owned())),
            }
        }
        let host = host_of(request);
        Self {
            path: request.uri().path().to_owned(),
            query: request.uri().query().map(str::to_owned),
            host,
            headers,
        }
    }

    fn header(&self, name: &str) -> Option<&str> {
        let name = name.to_ascii_lowercase();
        self.headers
            .iter()
            .find(|(candidate, _)| *candidate == name)
            .map(|(_, value)| value.as_str())
    }

    fn cookie(&self, name: &str) -> Option<String> {
        self.header("cookie")?
            .split(';')
            .filter_map(|pair| pair.trim().split_once('='))
            .find(|(key, _)| *key == name)
            .map(|(_, value)| decode(value.trim_matches('"')))
    }

    fn query_value(&self, name: &str) -> Option<String> {
        query_pairs(self.query.as_deref())
            .into_iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value)
    }
}

/// The host a request is for, without its port and in lower case: from the
/// URI (HTTP/2 and HTTP/3) or the `Host` header (HTTP/1.1).
pub fn host_of<B>(request: &http::Request<B>) -> Option<String> {
    request
        .uri()
        .host()
        .map(str::to_owned)
        .or_else(|| {
            request
                .headers()
                .get(http::header::HOST)
                .and_then(|value| value.to_str().ok())
                .map(|host| strip_port(host).to_owned())
        })
        .map(|host| host.to_ascii_lowercase())
}

fn strip_port(host: &str) -> &str {
    if host.starts_with('[') {
        return host
            .split_once(']')
            .map_or(host, |(address, _)| &host[..=address.len()]);
    }
    host.split_once(':').map_or(host, |(name, _)| name)
}

fn decode(value: &str) -> String {
    percent_decode_str(value).decode_utf8_lossy().into_owned()
}

fn query_pairs(query: Option<&str>) -> Vec<(String, String)> {
    query
        .unwrap_or("")
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            (
                decode(&key.replace('+', " ")),
                decode(&value.replace('+', " ")),
            )
        })
        .collect()
}

/// Characters escaped in a value placed into a path segment.
const SEGMENT: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'/')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'`')
    .add(b'{')
    .add(b'}');
/// Characters escaped in a value placed into the query.
const QUERY: &AsciiSet = &SEGMENT.add(b'&').add(b'=').add(b'+');

/// A captured value, and whether it is already encoded for a URL path.
#[derive(Debug, Clone)]
struct Capture {
    name: String,
    value: String,
    encoded: bool,
}

struct Source {
    table: RouteTable,
}

impl Source {
    fn compile(
        setting: &str,
        source: &str,
        converters: &Converters,
    ) -> Result<(Self, Vec<String>), RuleError> {
        let parsed = parse(source, converters)
            .map_err(|error| rule_error(&format!("{setting}.source"), error.to_string()))?;
        let names = parsed
            .parameters
            .iter()
            .map(|spec| spec.name.clone())
            .collect();
        let mut table = RouteTable::new();
        let methods = || vec!["GET".to_owned()];
        table
            .insert(
                RouteDefinition::new(0, &parsed.matcher_path, methods())
                    .with_parameters(parsed.parameters.clone()),
            )
            .map_err(|error| rule_error(&format!("{setting}.source"), error.to_string()))?;
        if let Some(shorter) = &parsed.without_optional_tail {
            table
                .insert(RouteDefinition::new(0, shorter, methods()))
                .map_err(|error| rule_error(&format!("{setting}.source"), error.to_string()))?;
        }
        Ok((Self { table }, names))
    }

    fn captures(&self, path: &str) -> Option<Vec<Capture>> {
        match self.table.find("GET", path) {
            RouteMatch::Found { parameters, .. } => Some(
                parameters
                    .into_iter()
                    .map(|(name, value)| Capture {
                        name,
                        value,
                        encoded: true,
                    })
                    .collect(),
            ),
            RouteMatch::MethodNotAllowed { .. } | RouteMatch::NotFound => None,
        }
    }
}

enum Test {
    Header(String),
    Cookie(String),
    Query(String),
    Host,
}

struct CompiledCondition {
    test: Test,
    value: Option<Regex>,
    /// The key, when a `has` condition without a value makes it available
    /// to the destination.
    captured_as: Option<String>,
}

fn is_identifier(name: &str) -> bool {
    let mut characters = name.chars();
    characters
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && characters.all(|character| character.is_ascii_alphanumeric() || character == '_')
}

fn compile_conditions(
    setting: &str,
    conditions: &[Condition],
    capturing: bool,
    names: &mut Vec<String>,
) -> Result<Vec<CompiledCondition>, RuleError> {
    conditions
        .iter()
        .enumerate()
        .map(|(index, condition)| {
            let at = format!("{setting}[{index}]");
            let (test, key, value) = match condition {
                Condition::Header { key, value } => (Test::Header(key.clone()), Some(key), value),
                Condition::Cookie { key, value } => (Test::Cookie(key.clone()), Some(key), value),
                Condition::Query { key, value } => (Test::Query(key.clone()), Some(key), value),
                Condition::Host { value } => (Test::Host, None, &Some(value.clone())),
            };
            let value = value
                .as_ref()
                .map(|expression| {
                    Regex::new(&format!("^(?:{expression})$")).map_err(|error| {
                        rule_error(&format!("{at}.value"), format!("does not compile: {error}"))
                    })
                })
                .transpose()?;
            let mut captured_as = None;
            if capturing {
                match &value {
                    Some(expression) => {
                        names.extend(expression.capture_names().flatten().map(str::to_owned));
                    }
                    None => {
                        if let Some(key) = key.filter(|key| is_identifier(key)) {
                            names.push(key.clone());
                            captured_as = Some(key.clone());
                        }
                    }
                }
            }
            Ok(CompiledCondition {
                test,
                value,
                captured_as,
            })
        })
        .collect()
}

impl CompiledCondition {
    /// Whether the request satisfies the condition, with what it captured.
    fn test(&self, facts: &Facts) -> Option<Vec<Capture>> {
        let actual = match &self.test {
            Test::Header(name) => facts.header(name).map(str::to_owned),
            Test::Cookie(name) => facts.cookie(name),
            Test::Query(name) => facts.query_value(name),
            Test::Host => facts.host.clone(),
        }?;
        let Some(expression) = &self.value else {
            return Some(
                self.captured_as
                    .iter()
                    .map(|name| Capture {
                        name: name.clone(),
                        value: actual.clone(),
                        encoded: false,
                    })
                    .collect(),
            );
        };
        let found = expression.captures(&actual)?;
        Some(
            expression
                .capture_names()
                .flatten()
                .filter_map(|name| {
                    Some(Capture {
                        name: name.to_owned(),
                        value: found.name(name)?.as_str().to_owned(),
                        encoded: false,
                    })
                })
                .collect(),
        )
    }
}

/// A destination split into fixed text and placeholders.
#[derive(Debug, Clone)]
enum Piece {
    Text(String),
    /// The name, and whether the placeholder stands in the query.
    Value(String, bool),
}

fn placeholder() -> Result<Regex, RuleError> {
    Regex::new(r"\[(?:\.\.\.)?([A-Za-z_][A-Za-z0-9_]*)\]")
        .map_err(|error| rule_error("placeholders", error.to_string()))
}

fn compile_template(
    setting: &str,
    template: &str,
    names: &[String],
    expression: &Regex,
) -> Result<Vec<Piece>, RuleError> {
    let query_start = template.find('?').unwrap_or(template.len());
    let mut pieces = Vec::new();
    let mut last = 0;
    for found in expression.captures_iter(template) {
        let (Some(whole), Some(name)) = (found.get(0), found.get(1)) else {
            continue;
        };
        if !names.iter().any(|known| known == name.as_str()) {
            return Err(rule_error(
                setting,
                format!(
                    "[{}] is not captured by the source or a has condition",
                    name.as_str()
                ),
            ));
        }
        pieces.push(Piece::Text(template[last..whole.start()].to_owned()));
        pieces.push(Piece::Value(
            name.as_str().to_owned(),
            whole.start() > query_start,
        ));
        last = whole.end();
    }
    pieces.push(Piece::Text(template[last..].to_owned()));
    Ok(pieces)
}

fn fill(pieces: &[Piece], captures: &[Capture], encode: bool) -> String {
    let mut output = String::new();
    for piece in pieces {
        match piece {
            Piece::Text(text) => output.push_str(text),
            Piece::Value(name, in_query) => {
                let Some(capture) = captures.iter().rev().find(|capture| capture.name == *name)
                else {
                    continue;
                };
                if !encode {
                    output.push_str(&decode_if(capture));
                } else if *in_query {
                    output.extend(utf8_percent_encode(&decode_if(capture), QUERY));
                } else if capture.encoded {
                    output.push_str(&capture.value);
                } else {
                    output.extend(utf8_percent_encode(&capture.value, SEGMENT));
                }
            }
        }
    }
    output
}

fn decode_if(capture: &Capture) -> String {
    if capture.encoded {
        decode(&capture.value)
    } else {
        capture.value.clone()
    }
}

struct Rule {
    source: Source,
    has: Vec<CompiledCondition>,
    missing: Vec<CompiledCondition>,
    /// For redirects and rewrites the destination; for header rules unused.
    destination: Vec<Piece>,
}

impl Rule {
    fn compile(
        setting: &str,
        source: &str,
        has: &[Condition],
        missing: &[Condition],
        converters: &Converters,
    ) -> Result<(Self, Vec<String>), RuleError> {
        let (source, mut names) = Source::compile(setting, source, converters)?;
        let has = compile_conditions(&format!("{setting}.has"), has, true, &mut names)?;
        let missing =
            compile_conditions(&format!("{setting}.missing"), missing, false, &mut names)?;
        Ok((
            Self {
                source,
                has,
                missing,
                destination: Vec::new(),
            },
            names,
        ))
    }

    fn matches(&self, facts: &Facts) -> Option<Vec<Capture>> {
        let mut captures = self.source.captures(&facts.path)?;
        for condition in &self.has {
            captures.extend(condition.test(facts)?);
        }
        if self
            .missing
            .iter()
            .any(|condition| condition.test(facts).is_some())
        {
            return None;
        }
        Some(captures)
    }
}

struct HeaderSet {
    rule: Rule,
    headers: Vec<(http::HeaderName, Vec<Piece>)>,
}

struct RedirectRule {
    rule: Rule,
    status: http::StatusCode,
}

/// When a rewrite applies, relative to static files and routes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    BeforeFiles,
    AfterFiles,
    Fallback,
}

/// Where a redirect sends the client.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedirectTo {
    pub status: http::StatusCode,
    pub location: String,
}

#[derive(Default)]
pub struct Rules {
    headers: Vec<HeaderSet>,
    redirects: Vec<RedirectRule>,
    before_files: Vec<Rule>,
    after_files: Vec<Rule>,
    fallback: Vec<Rule>,
}

impl Rules {
    pub fn new(config: &AppConfig, converters: &Converters) -> Result<Self, RuleError> {
        let expression = placeholder()?;
        let headers = config
            .headers
            .iter()
            .enumerate()
            .map(|(index, rule)| compile_headers(index, rule, converters, &expression))
            .collect::<Result<_, _>>()?;
        let redirects = config
            .redirects
            .iter()
            .enumerate()
            .map(|(index, redirect)| compile_redirect(index, redirect, converters, &expression))
            .collect::<Result<_, _>>()?;
        let rewrites = |phase: &str, rules: &[Rewrite]| {
            rules
                .iter()
                .enumerate()
                .map(|(index, rewrite)| {
                    compile_rewrite(
                        &format!("rewrites.{phase}[{index}]"),
                        rewrite,
                        converters,
                        &expression,
                    )
                })
                .collect::<Result<Vec<_>, _>>()
        };
        Ok(Self {
            headers,
            redirects,
            before_files: rewrites("beforeFiles", &config.rewrites.before_files)?,
            after_files: rewrites("afterFiles", &config.rewrites.after_files)?,
            fallback: rewrites("fallback", &config.rewrites.fallback)?,
        })
    }

    pub fn is_empty(&self) -> bool {
        self.headers.is_empty()
            && self.redirects.is_empty()
            && self.before_files.is_empty()
            && self.after_files.is_empty()
            && self.fallback.is_empty()
    }

    /// The headers every matching rule adds to the response, in order; a
    /// later rule's value for the same name wins.
    pub fn headers(&self, facts: &Facts) -> Vec<(http::HeaderName, http::HeaderValue)> {
        let mut found = Vec::new();
        for set in &self.headers {
            let Some(captures) = set.rule.matches(facts) else {
                continue;
            };
            for (name, pieces) in &set.headers {
                let text = fill(pieces, &captures, false);
                match http::HeaderValue::from_str(&text) {
                    Ok(value) => found.push((name.clone(), value)),
                    Err(error) => {
                        tracing::warn!(%error, header = %name, path = facts.path, "a configured header value is not valid with the request's values and is left out");
                    }
                }
            }
        }
        found
    }

    /// The first redirect that matches.
    pub fn redirect(&self, facts: &Facts) -> Option<RedirectTo> {
        self.redirects.iter().find_map(|redirect| {
            let captures = redirect.rule.matches(facts)?;
            Some(RedirectTo {
                status: redirect.status,
                location: with_query(
                    &fill(&redirect.rule.destination, &captures, true),
                    facts.query.as_deref(),
                ),
            })
        })
    }

    /// The path and query the first matching rewrite of `phase` leads to.
    pub fn rewrite(&self, phase: Phase, facts: &Facts) -> Option<String> {
        let rules = match phase {
            Phase::BeforeFiles => &self.before_files,
            Phase::AfterFiles => &self.after_files,
            Phase::Fallback => &self.fallback,
        };
        rules.iter().find_map(|rule| {
            let captures = rule.matches(facts)?;
            Some(with_query(
                &fill(&rule.destination, &captures, true),
                facts.query.as_deref(),
            ))
        })
    }

    /// What the server does with a request when no static file answers it.
    /// `route` tells whether a route answers a path, and whether that route
    /// is made only of fixed text; it is how the pipeline decides whether
    /// rewrites after files and fallback rewrites apply.
    pub fn evaluate(&self, facts: &Facts, route: impl Fn(&str) -> Option<bool>) -> Outcome {
        let headers = self.headers(facts);
        if let Some(redirect) = self.redirect(facts) {
            return Outcome {
                headers,
                redirect: Some(redirect),
                rewrite: None,
            };
        }
        let mut facts = facts.clone();
        let mut rewritten = None;
        let mut follow = |target: String, facts: &mut Facts| {
            let (path, query) = match target.split_once('?') {
                Some((path, query)) => (path.to_owned(), Some(query.to_owned())),
                None => (target.clone(), None),
            };
            facts.path = path;
            facts.query = query;
            rewritten = Some(target);
        };
        if let Some(target) = self.rewrite(Phase::BeforeFiles, &facts) {
            follow(target, &mut facts);
        }
        if route(&facts.path) != Some(true)
            && let Some(target) = self.rewrite(Phase::AfterFiles, &facts)
        {
            follow(target, &mut facts);
        }
        if route(&facts.path).is_none()
            && let Some(target) = self.rewrite(Phase::Fallback, &facts)
        {
            follow(target, &mut facts);
        }
        Outcome {
            headers,
            redirect: None,
            rewrite: rewritten,
        }
    }
}

/// What the rules do to one request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    pub headers: Vec<(http::HeaderName, http::HeaderValue)>,
    pub redirect: Option<RedirectTo>,
    /// The path and query the request was rewritten to.
    pub rewrite: Option<String>,
}

/// `destination` with the request's query parameters added, except those the
/// destination sets itself.
fn with_query(destination: &str, query: Option<&str>) -> String {
    let Some(query) = query.filter(|query| !query.is_empty()) else {
        return destination.to_owned();
    };
    let (base, own) = match destination.split_once('?') {
        Some((base, own)) => (base, Some(own)),
        None => (destination, None),
    };
    let set: Vec<String> = query_pairs(own).into_iter().map(|(key, _)| key).collect();
    let kept: Vec<&str> = query
        .split('&')
        .filter(|pair| {
            let key = pair.split_once('=').map_or(*pair, |(key, _)| key);
            !pair.is_empty() && !set.contains(&decode(&key.replace('+', " ")))
        })
        .collect();
    let mut parameters: Vec<&str> = own.into_iter().filter(|own| !own.is_empty()).collect();
    parameters.extend(kept);
    if parameters.is_empty() {
        base.to_owned()
    } else {
        format!("{base}?{}", parameters.join("&"))
    }
}

fn compile_headers(
    index: usize,
    rule: &HeaderRule,
    converters: &Converters,
    expression: &Regex,
) -> Result<HeaderSet, RuleError> {
    let setting = format!("headers[{index}]");
    let (compiled, names) =
        Rule::compile(&setting, &rule.source, &rule.has, &rule.missing, converters)?;
    let headers = rule
        .headers
        .iter()
        .enumerate()
        .map(|(position, pair)| {
            let at = format!("{setting}.headers[{position}]");
            let name = http::HeaderName::from_bytes(pair.key.as_bytes())
                .map_err(|_| rule_error(&format!("{at}.key"), "is not a header name"))?;
            Ok((
                name,
                compile_template(&format!("{at}.value"), &pair.value, &names, expression)?,
            ))
        })
        .collect::<Result<_, RuleError>>()?;
    Ok(HeaderSet {
        rule: compiled,
        headers,
    })
}

fn compile_redirect(
    index: usize,
    redirect: &Redirect,
    converters: &Converters,
    expression: &Regex,
) -> Result<RedirectRule, RuleError> {
    let setting = format!("redirects[{index}]");
    let (mut rule, names) = Rule::compile(
        &setting,
        &redirect.source,
        &redirect.has,
        &redirect.missing,
        converters,
    )?;
    rule.destination = compile_template(
        &format!("{setting}.destination"),
        &redirect.destination,
        &names,
        expression,
    )?;
    let status = http::StatusCode::from_u16(redirect.status_code)
        .ok()
        .filter(http::StatusCode::is_redirection)
        .ok_or_else(|| rule_error(&format!("{setting}.statusCode"), "is not a redirect status"))?;
    Ok(RedirectRule { rule, status })
}

fn compile_rewrite(
    setting: &str,
    rewrite: &Rewrite,
    converters: &Converters,
    expression: &Regex,
) -> Result<Rule, RuleError> {
    if !rewrite.destination.starts_with('/') {
        return Err(rule_error(
            &format!("{setting}.destination"),
            "must be a path on this server; rewriting to other servers is not supported",
        ));
    }
    let (mut rule, names) = Rule::compile(
        setting,
        &rewrite.source,
        &rewrite.has,
        &rewrite.missing,
        converters,
    )?;
    rule.destination = compile_template(
        &format!("{setting}.destination"),
        &rewrite.destination,
        &names,
        expression,
    )?;
    Ok(rule)
}

/// One entry of the bundle's `middleware` export.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct MiddlewareEntry {
    /// `None` matches every request that reaches the application.
    matcher: Option<Vec<MatcherEntry>>,
    /// Whether it runs for prerendered pages too.
    #[serde(default = "applies_to_prerendered")]
    prerendered: bool,
}

fn applies_to_prerendered() -> bool {
    true
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct MatcherEntry {
    source: String,
    #[serde(default)]
    has: Vec<Condition>,
    #[serde(default)]
    missing: Vec<Condition>,
}

/// Which of the application's global middleware a request goes through,
/// decided here so a request skips the ones whose matchers exclude it.
#[derive(Default)]
pub(crate) struct MiddlewareMatchers {
    entries: Vec<Option<Vec<Rule>>>,
    /// By position: whether the middleware runs for prerendered pages.
    prerendered: Vec<bool>,
}

impl MiddlewareMatchers {
    pub(crate) fn new(
        exported: Option<&serde_json::Value>,
        converters: &Converters,
    ) -> Result<Self, RuleError> {
        let Some(exported) = exported else {
            return Ok(Self::default());
        };
        let entries: Vec<MiddlewareEntry> =
            serde_json::from_value(exported.clone()).map_err(|error| {
                rule_error("middleware", format!("is not a list of matchers: {error}"))
            })?;
        let prerendered = entries.iter().map(|entry| entry.prerendered).collect();
        let entries = entries
            .iter()
            .enumerate()
            .map(|(index, entry)| {
                entry
                    .matcher
                    .as_ref()
                    .map(|matchers| {
                        matchers
                            .iter()
                            .enumerate()
                            .map(|(position, matcher)| {
                                let setting = format!("middleware[{index}].matcher[{position}]");
                                Rule::compile(
                                    &setting,
                                    &matcher.source,
                                    &matcher.has,
                                    &matcher.missing,
                                    converters,
                                )
                                .map(|(rule, _)| rule)
                            })
                            .collect::<Result<Vec<_>, _>>()
                    })
                    .transpose()
            })
            .collect::<Result<_, _>>()?;
        Ok(Self {
            entries,
            prerendered,
        })
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// The positions of the middleware that apply to a prerendered page, in
    /// order: those matching that do not leave prerendered pages alone.
    pub(crate) fn matching_prerendered(&self, facts: &Facts) -> Vec<usize> {
        self.matching(facts)
            .into_iter()
            .filter(|index| self.prerendered.get(*index).copied().unwrap_or(true))
            .collect()
    }

    /// The positions of the middleware that apply, in order.
    pub(crate) fn matching(&self, facts: &Facts) -> Vec<usize> {
        self.entries
            .iter()
            .enumerate()
            .filter(|(_, rules)| match rules {
                None => true,
                Some(rules) => rules.iter().any(|rule| rule.matches(facts).is_some()),
            })
            .map(|(index, _)| index)
            .collect()
    }
}
