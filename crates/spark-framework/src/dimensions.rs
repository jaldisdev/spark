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

//! Request dimensions: values Rust works out for each request (the locale,
//! a tenant, a variant) that the application reads, and that cached data and
//! the browser's cached pages are kept apart by.
//!
//! Middleware sets them before the application runs:
//!
//! ```ignore
//! pub async fn middleware(mut request: Request, next: Next) -> Response {
//!     spark::dimensions::set(&mut request, "surface", "de");
//!     next.run(request).await
//! }
//! ```
//!
//! Server JavaScript reads them with `dimensions()` from `@jaldis/spark/server`
//! and native handlers with `RouteContext::dimension`. Every cached `fetch`
//! response is kept per combination of them, and the client router drops the
//! pages it cached when they change.

use std::collections::BTreeMap;

use crate::http::Request;

/// The dimensions of one request, by name.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Dimensions(BTreeMap<String, String>);

impl Dimensions {
    pub fn get(&self, name: &str) -> Option<&str> {
        self.0.get(name).map(String::as_str)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.0
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
    }

    pub(crate) fn to_json(&self) -> serde_json::Value {
        serde_json::Value::Object(
            self.0
                .iter()
                .map(|(name, value)| (name.clone(), serde_json::Value::String(value.clone())))
                .collect(),
        )
    }
}

/// Set a dimension of `request`, replacing an earlier value of the same name.
pub fn set(request: &mut Request, name: impl Into<String>, value: impl Into<String>) {
    request
        .extensions_mut()
        .get_or_insert_default::<Dimensions>()
        .0
        .insert(name.into(), value.into());
}

/// The dimensions set for `request` so far.
pub fn of(request: &Request) -> Dimensions {
    request
        .extensions()
        .get::<Dimensions>()
        .cloned()
        .unwrap_or_default()
}
