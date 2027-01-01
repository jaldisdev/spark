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

//! The data cache's side of `fetch`, as commands of the framework plugin.
//! Bodies cross as text when they are UTF-8 and as base64 otherwise.

use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use spark_runtime::command::{Command, CommandCall, CommandContext, CommandError, Signature};

use crate::cache::path_tags;
use crate::fetch_cache::{CachedResponse, FetchCache, Lookup, Request, Settled, Store};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
    encoding: Encoding,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Encoding {
    Text,
    Base64,
}

impl WireResponse {
    fn from_cached(response: CachedResponse) -> Self {
        let (body, encoding) = match String::from_utf8(response.body.to_vec()) {
            Ok(text) => (text, Encoding::Text),
            Err(_) => (BASE64.encode(&response.body), Encoding::Base64),
        };
        Self {
            status: response.status,
            headers: response.headers,
            body,
            encoding,
        }
    }

    fn into_cached(self) -> Result<CachedResponse, CommandError> {
        let body =
            match self.encoding {
                Encoding::Text => Bytes::from(self.body),
                Encoding::Base64 => Bytes::from(BASE64.decode(self.body).map_err(|error| {
                    CommandError::new(format!("the body is not base64: {error}"))
                })?),
            };
        Ok(CachedResponse {
            status: self.status,
            headers: self.headers,
            body,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LookupParameters {
    key: String,
    store: Option<Store>,
    revalidate: Option<u64>,
    #[serde(default)]
    tags: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PutParameters {
    key: String,
    store: Option<Store>,
    response: WireResponse,
    /// For results whose lifetime and tags are known only once computed.
    #[serde(default)]
    settled: Option<SettledParameters>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SettledParameters {
    revalidate: Option<u64>,
    expire: Option<u64>,
    #[serde(default)]
    tags: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReleaseParameters {
    key: String,
    store: Option<Store>,
}

fn parameters<T: for<'de> Deserialize<'de>>(
    parameters: Vec<Value>,
    command: &str,
) -> Result<T, CommandError> {
    serde_json::from_value(parameters.into_iter().next().unwrap_or_default())
        .map_err(|error| CommandError::new(format!("{command}: {error}")))
}

fn failed(error: impl std::fmt::Display) -> CommandError {
    CommandError::new(error.to_string())
}

fn asynchronous(
    call: impl Fn(Arc<FetchCache>, CommandContext, Vec<Value>) -> spark_runtime::command::CommandFuture
    + Send
    + Sync
    + 'static,
) -> CommandCall {
    CommandCall::Async(Arc::new(move |context, arguments| {
        match context.state::<Arc<FetchCache>>() {
            Ok(cache) => call(Arc::clone(&cache), context, arguments),
            Err(error) => Box::pin(async move { Err(error) }),
        }
    }))
}

fn signature(parameter: &str, returns: &str) -> Signature {
    Signature {
        parameters: vec![("request".to_owned(), parameter.to_owned())],
        returns: returns.to_owned(),
    }
}

pub(crate) fn commands() -> [Command; 3] {
    let lookup = Command {
        name: "cacheLookup",
        call: asynchronous(|cache, context, arguments| {
            Box::pin(async move {
                let request: LookupParameters = parameters(arguments, "cacheLookup")?;
                // The page being rendered tags what it fetches, so
                // `revalidatePath` reaches it.
                let mut tags = request.tags;
                if let Some(url) = context
                    .request()
                    .and_then(|info| http::Uri::try_from(info.url.as_str()).ok())
                {
                    tags.extend(path_tags(url.path()));
                }
                let lookup = cache
                    .lookup(&Request {
                        key: request.key,
                        store: request.store,
                        revalidate: request.revalidate,
                        tags,
                    })
                    .await
                    .map_err(failed)?;
                crate::metrics::fetch_cache_lookup(match &lookup {
                    Lookup::Fresh(_) => "fresh",
                    Lookup::Stale { .. } => "stale",
                    Lookup::Miss { lease: true } => "miss",
                    Lookup::Miss { lease: false } => "bypass",
                });
                let answer = match lookup {
                    Lookup::Fresh(response) => serde_json::json!({
                        "kind": "fresh",
                        "response": WireResponse::from_cached(response),
                    }),
                    Lookup::Stale { response, refresh } => serde_json::json!({
                        "kind": "stale",
                        "response": WireResponse::from_cached(response),
                        "refresh": refresh,
                    }),
                    Lookup::Miss { lease } => serde_json::json!({ "kind": "miss", "lease": lease }),
                };
                Ok(answer)
            })
        }),
        signature: signature("unknown", "unknown"),
    };
    let put = Command {
        name: "cachePut",
        call: asynchronous(|cache, _context, arguments| {
            Box::pin(async move {
                let request: PutParameters = parameters(arguments, "cachePut")?;
                cache
                    .put(
                        &request.key,
                        request.store,
                        request.response.into_cached()?,
                        request.settled.map(|settled| Settled {
                            revalidate: settled.revalidate,
                            expire: settled.expire,
                            tags: settled.tags,
                        }),
                    )
                    .await
                    .map_err(failed)?;
                Ok(Value::Null)
            })
        }),
        signature: signature("unknown", "void"),
    };
    let release = Command {
        name: "cacheRelease",
        call: CommandCall::Sync(Arc::new(|context, arguments| {
            let cache = context.state::<Arc<FetchCache>>()?;
            let request: ReleaseParameters = parameters(arguments, "cacheRelease")?;
            cache.release(&request.key, request.store).map_err(failed)?;
            Ok(Value::Null)
        })),
        signature: signature("unknown", "void"),
    };
    [lookup, put, release]
}
