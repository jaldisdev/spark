//
// This source file is part of the Spark open source project.
//
// Copyright (c) 2026 Jaldis B.V.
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
