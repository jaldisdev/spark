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

//! The application's `spark.config.ts`, as the build writes it for the server.
//!
//! The build has checked it already. It is checked again here because the
//! file sits on disk beside the bundle and the server must not act on a
//! setting it would misread.

use std::collections::BTreeMap;
use std::path::Path;

use regex::Regex;
use serde::Deserialize;
use spark_router::pattern::ParamKind;
use spark_router::{Converter, Converters};

#[derive(Debug, thiserror::Error)]
pub enum AppConfigError {
    #[error("reading {path}: {source}")]
    Read {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("{path} is not a valid Spark configuration: {source}")]
    Parse {
        path: String,
        #[source]
        source: serde_json::Error,
    },
    #[error("{setting}: {reason}")]
    Invalid { setting: String, reason: String },
}

fn invalid(setting: impl Into<String>, reason: impl Into<String>) -> AppConfigError {
    AppConfigError::Invalid {
        setting: setting.into(),
        reason: reason.into(),
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppConfig {
    #[serde(default)]
    pub converters: BTreeMap<String, ConverterConfig>,
    /// Variables server JavaScript may read from `process.env`, by name; their
    /// values come from the server's own environment when it starts.
    #[serde(default)]
    pub environment: Vec<String>,
    /// Trees of routes for some hosts: `src/app/<name>` answers the names
    /// listed, `src/app/default` every other host.
    #[serde(default)]
    pub hosts: spark_router::manifest::Hosts,
    #[serde(default)]
    pub redirects: Vec<Redirect>,
    #[serde(default)]
    pub rewrites: Rewrites,
    #[serde(default)]
    pub headers: Vec<HeaderRule>,
    #[serde(default)]
    pub server: ServerDefaults,
    #[serde(default)]
    pub kv: KvSettings,
    #[serde(default)]
    pub fetch_cache: FetchCacheConfig,
    #[serde(default)]
    pub images: ImagesConfig,
    /// Whether responses carry `Server: spark`; on unless `false`.
    #[serde(default)]
    pub server_header: Option<bool>,
    /// Whether responses for prerendered pages carry `spark-cache`; on unless `false`.
    #[serde(default)]
    pub cache_header: Option<bool>,
    #[serde(default)]
    pub actions: ActionsConfig,
    /// The path the application is served under, such as `/docs`; empty
    /// when it is served from the root.
    #[serde(default)]
    pub base_path: String,
    /// Identifies a production build's browser code; absent in development.
    #[serde(default)]
    pub build_id: Option<String>,
    /// Whether every page is prerendered as a static shell, those whose
    /// parameters the build did not list after their first request.
    #[serde(default)]
    pub cache_components: bool,
}

/// Which requests may run server actions.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct ActionsConfig {
    /// The largest request body an action accepts.
    pub max_body_bytes: u64,
    /// Hosts other than the request's own whose pages may call actions, as
    /// `Origin` names them; `*` stands for one label.
    pub allowed_origins: Vec<String>,
}

impl Default for ActionsConfig {
    fn default() -> Self {
        Self {
            max_body_bytes: 1024 * 1024,
            allowed_origins: Vec::new(),
        }
    }
}

impl ActionsConfig {
    /// Whether `origin`, the host and port of an `Origin` header, is one of
    /// the allowed ones.
    pub fn allows(&self, origin: &str) -> bool {
        self.allowed_origins
            .iter()
            .any(|pattern| origin_matches(pattern, origin))
    }
}

fn origin_matches(pattern: &str, origin: &str) -> bool {
    let (pattern_host, pattern_port) = split_port(pattern);
    let (host, port) = split_port(origin);
    if pattern_port != port {
        return false;
    }
    let pattern_labels: Vec<&str> = pattern_host.split('.').collect();
    let labels: Vec<&str> = host.split('.').collect();
    pattern_labels.len() == labels.len()
        && pattern_labels
            .iter()
            .zip(&labels)
            .all(|(expected, label)| *expected == "*" || expected.eq_ignore_ascii_case(label))
}

fn split_port(host: &str) -> (&str, Option<&str>) {
    match host.rsplit_once(':') {
        Some((name, port)) => (name, Some(port)),
        None => (host, None),
    }
}

fn valid_allowed_origin(pattern: &str) -> bool {
    let (host, port) = split_port(pattern);
    let port_valid = port.is_none_or(|port| {
        !port.is_empty() && port.len() <= 5 && port.bytes().all(|byte| byte.is_ascii_digit())
    });
    port_valid
        && host.split('.').all(|label| {
            label == "*"
                || (!label.is_empty()
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label.bytes().all(|byte| {
                        byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'
                    }))
        })
}

fn valid_base_path(path: &str) -> bool {
    if path.is_empty() {
        return true;
    }
    path.strip_prefix('/').is_some_and(|rest| {
        rest.split('/').all(|segment| {
            !segment.is_empty()
                && segment.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'~' | b'-')
                })
        })
    })
}

/// What the image endpoint may produce, and from where.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct ImagesConfig {
    /// Widths for images that span a share of the viewport.
    pub device_sizes: Vec<u32>,
    /// Widths for images of a fixed size, smaller than the device sizes.
    pub image_sizes: Vec<u32>,
    pub qualities: Vec<u8>,
    /// Formats to offer browsers that accept them, in order of preference.
    pub formats: Vec<String>,
    /// Hosts and paths remote images may come from.
    pub remote_patterns: Vec<RemotePattern>,
    /// The least time, in seconds, browsers and the server keep a result.
    #[serde(rename = "minimumCacheTTL")]
    pub minimum_cache_ttl: u64,
    /// The most disk space resized images may take; `0` keeps none.
    pub max_cache_bytes: u64,
}

impl Default for ImagesConfig {
    fn default() -> Self {
        Self {
            device_sizes: vec![640, 750, 828, 1080, 1200, 1920, 2048, 3840],
            image_sizes: vec![32, 48, 64, 96, 128, 256, 384],
            qualities: vec![75],
            formats: vec!["image/webp".to_owned()],
            remote_patterns: Vec::new(),
            minimum_cache_ttl: 4 * 60 * 60,
            max_cache_bytes: 512 * 1024 * 1024,
        }
    }
}

/// A remote image source. `hostname` and `pathname` may use `*` for one
/// label or segment and `**` for any number of them.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemotePattern {
    pub protocol: Option<String>,
    pub hostname: String,
    pub port: Option<String>,
    pub pathname: Option<String>,
    pub search: Option<String>,
}

/// How `fetch` keeps the responses it may cache.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FetchCacheConfig {
    /// `memory` (the default) or `kv`, which needs a shared store.
    pub store: Option<crate::fetch_cache::Store>,
    pub max_memory_bytes: Option<usize>,
}

impl FetchCacheConfig {
    pub fn settings(&self) -> crate::fetch_cache::FetchCacheSettings {
        let defaults = crate::fetch_cache::FetchCacheSettings::default();
        crate::fetch_cache::FetchCacheSettings {
            enabled: defaults.enabled,
            store: self.store.unwrap_or(defaults.store),
            max_memory_bytes: self.max_memory_bytes.unwrap_or(defaults.max_memory_bytes),
        }
    }
}

/// How the application uses the key-value store. Where the store is comes
/// from the environment, not the build.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KvSettings {
    /// Put before every key, so applications can share one Redis server.
    pub prefix: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConverterType {
    Text,
    Integer,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConverterConfig {
    pub pattern: String,
    pub rank: u8,
    #[serde(rename = "type")]
    pub kind: ConverterType,
}

/// A request property a rule depends on.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Condition {
    Header { key: String, value: Option<String> },
    Cookie { key: String, value: Option<String> },
    Query { key: String, value: Option<String> },
    Host { value: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Redirect {
    pub source: String,
    pub destination: String,
    pub status_code: u16,
    #[serde(default)]
    pub has: Vec<Condition>,
    #[serde(default)]
    pub missing: Vec<Condition>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rewrite {
    pub source: String,
    pub destination: String,
    #[serde(default)]
    pub has: Vec<Condition>,
    #[serde(default)]
    pub missing: Vec<Condition>,
}

/// Rewrites by when they apply, relative to static files and routes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rewrites {
    #[serde(default)]
    pub before_files: Vec<Rewrite>,
    #[serde(default)]
    pub after_files: Vec<Rewrite>,
    #[serde(default)]
    pub fallback: Vec<Rewrite>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeaderRule {
    pub source: String,
    pub headers: Vec<HeaderPair>,
    #[serde(default)]
    pub has: Vec<Condition>,
    #[serde(default)]
    pub missing: Vec<Condition>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HeaderPair {
    pub key: String,
    pub value: String,
}

/// Defaults for `spark start`; its options take precedence.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServerDefaults {
    pub host: Option<String>,
    pub port: Option<u16>,
    pub isolates: Option<usize>,
}

const REDIRECT_STATUSES: [u16; 5] = [301, 302, 303, 307, 308];

impl AppConfig {
    /// The variables server JavaScript sees in `process.env`: those named in
    /// `environment` that the server's environment sets.
    pub fn exposed_environment(&self) -> Vec<(String, String)> {
        self.environment
            .iter()
            .filter_map(|name| Some((name.clone(), std::env::var(name).ok()?)))
            .collect()
    }

    pub fn load(path: &Path) -> Result<Self, AppConfigError> {
        let text = std::fs::read_to_string(path).map_err(|source| AppConfigError::Read {
            path: path.display().to_string(),
            source,
        })?;
        let config: Self = serde_json::from_str(&text).map_err(|source| AppConfigError::Parse {
            path: path.display().to_string(),
            source,
        })?;
        config.validate()?;
        Ok(config)
    }

    pub fn validate(&self) -> Result<(), AppConfigError> {
        let built_in = Converters::default();
        for (name, converter) in &self.converters {
            let setting = format!("converters.{name}");
            if built_in.get(name).is_some() {
                return Err(invalid(setting, "would replace a built-in converter"));
            }
            if !(1..=89).contains(&converter.rank) {
                return Err(invalid(
                    format!("{setting}.rank"),
                    "must be a whole number from 1 to 89",
                ));
            }
            Regex::new(&format!("^(?:{})$", converter.pattern)).map_err(|error| {
                invalid(
                    format!("{setting}.pattern"),
                    format!("does not compile: {error}"),
                )
            })?;
        }
        for (index, name) in self.environment.iter().enumerate() {
            let valid = name
                .chars()
                .next()
                .is_some_and(|first| first.is_ascii_uppercase() || first == '_')
                && name.chars().all(|character| {
                    character.is_ascii_uppercase() || character.is_ascii_digit() || character == '_'
                });
            if !valid {
                return Err(invalid(
                    format!("environment[{index}]"),
                    format!("{name:?} is not an environment variable's name"),
                ));
            }
        }
        let mut claimed: BTreeMap<&str, &str> = BTreeMap::new();
        for (name, names) in &self.hosts {
            let setting = format!("hosts.{name}");
            if name == spark_router::manifest::DEFAULT_TREE {
                return Err(invalid(
                    setting,
                    "`default` is not configured: src/app/default answers every host the setting does not name",
                ));
            }
            let directory_name = !name.is_empty()
                && name.chars().all(|character| {
                    character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-'
                });
            if !directory_name {
                return Err(invalid(
                    setting,
                    "name it with lowercase letters, digits and `-`: it is the directory under src/app",
                ));
            }
            for host in names {
                if !spark_router::manifest::is_host_name(host) {
                    return Err(invalid(
                        setting,
                        format!(
                            "{host:?} is not a host name; write it in lower case, without a port"
                        ),
                    ));
                }
                if let Some(other) = claimed.insert(host, name) {
                    return Err(invalid(
                        setting,
                        format!("{host:?} is already one of hosts.{other}"),
                    ));
                }
            }
        }
        for (index, redirect) in self.redirects.iter().enumerate() {
            if !REDIRECT_STATUSES.contains(&redirect.status_code) {
                return Err(invalid(
                    format!("redirects[{index}].statusCode"),
                    "must be 301, 302, 303, 307 or 308",
                ));
            }
        }
        for (index, rule) in self.headers.iter().enumerate() {
            for (position, pair) in rule.headers.iter().enumerate() {
                let setting = format!("headers[{index}].headers[{position}]");
                http::HeaderName::from_bytes(pair.key.as_bytes())
                    .map_err(|_| invalid(format!("{setting}.key"), "is not a header name"))?;
                http::HeaderValue::from_str(&pair.value).map_err(|_| {
                    invalid(format!("{setting}.value"), "is not a valid header value")
                })?;
            }
        }
        if self.kv.prefix.as_deref() == Some("") {
            return Err(invalid("kv.prefix", "must not be empty"));
        }
        if self.server.isolates == Some(0) {
            return Err(invalid("server.isolates", "must be at least 1"));
        }
        if self.actions.max_body_bytes == 0 {
            return Err(invalid("actions.maxBodyBytes", "must be at least 1"));
        }
        for (index, pattern) in self.actions.allowed_origins.iter().enumerate() {
            if !valid_allowed_origin(pattern) {
                return Err(invalid(
                    format!("actions.allowedOrigins[{index}]"),
                    format!("{pattern:?} is not a host name in lower case with an optional port"),
                ));
            }
        }
        if !valid_base_path(&self.base_path) {
            return Err(invalid(
                "basePath",
                format!(
                    "{:?} must be segments of letters, digits, `.`, `_`, `~` and `-`, each after a `/`",
                    self.base_path
                ),
            ));
        }
        if self
            .build_id
            .as_deref()
            .is_some_and(|id| id.is_empty() || http::HeaderValue::from_str(id).is_err())
        {
            return Err(invalid("buildId", "must be text a header can carry"));
        }
        self.images.validate()?;
        Ok(())
    }

    /// The configured converters, for registering with the router.
    pub fn converters(&self) -> impl Iterator<Item = (&str, Converter)> {
        self.converters.iter().map(|(name, converter)| {
            let mut registered = Converter::new(converter.pattern.clone(), converter.rank);
            registered.kind = match converter.kind {
                ConverterType::Text => ParamKind::Text,
                ConverterType::Integer => ParamKind::Integer,
            };
            (name.as_str(), registered)
        })
    }
}

const IMAGE_FORMATS: &[&str] = &["image/avif", "image/webp"];

impl ImagesConfig {
    fn validate(&self) -> Result<(), AppConfigError> {
        for (setting, widths) in [
            ("images.deviceSizes", &self.device_sizes),
            ("images.imageSizes", &self.image_sizes),
        ] {
            if widths.iter().any(|width| !(1..=16384).contains(width)) {
                return Err(invalid(setting, "must hold widths from 1 to 16384"));
            }
        }
        if self.device_sizes.is_empty() {
            return Err(invalid("images.deviceSizes", "must not be empty"));
        }
        if self.qualities.is_empty()
            || self
                .qualities
                .iter()
                .any(|quality| !(1..=100).contains(quality))
        {
            return Err(invalid(
                "images.qualities",
                "must hold qualities from 1 to 100",
            ));
        }
        if let Some(format) = self
            .formats
            .iter()
            .find(|format| !IMAGE_FORMATS.contains(&format.as_str()))
        {
            return Err(invalid(
                "images.formats",
                format!("may hold image/avif and image/webp, not {format}"),
            ));
        }
        for (index, pattern) in self.remote_patterns.iter().enumerate() {
            let setting = format!("images.remotePatterns[{index}]");
            if let Some(protocol) = &pattern.protocol
                && protocol != "http"
                && protocol != "https"
            {
                return Err(invalid(
                    format!("{setting}.protocol"),
                    "must be http or https",
                ));
            }
            if pattern.hostname.is_empty() || pattern.hostname.contains('/') {
                return Err(invalid(
                    format!("{setting}.hostname"),
                    "must be a host name",
                ));
            }
            if let Some(pathname) = &pattern.pathname
                && !pathname.starts_with('/')
            {
                return Err(invalid(format!("{setting}.pathname"), "must start with /"));
            }
        }
        Ok(())
    }

    /// Every width the endpoint produces.
    pub fn widths(&self) -> Vec<u32> {
        let mut widths: Vec<u32> = self
            .device_sizes
            .iter()
            .chain(&self.image_sizes)
            .copied()
            .collect();
        widths.sort_unstable();
        widths.dedup();
        widths
    }
}
