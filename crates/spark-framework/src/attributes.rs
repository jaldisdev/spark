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

//! Request attributes: values Rust middleware works out for one request and
//! hands to the application, such as the visitor's session or a fresh access
//! token.
//!
//! Unlike [dimensions](crate::dimensions), attributes do not keep cached data
//! apart and never reach the browser: they are for server code only. They
//! cannot be forged by a client either, as they travel beside the request
//! rather than in its headers.
//!
//! ```ignore
//! pub async fn middleware(mut request: Request, next: Next) -> Response {
//!     let session = load_session(&request).await;
//!     spark::attributes::set(&mut request, "session", &session)?;
//!     next.run(request).await
//! }
//! ```
//!
//! Server JavaScript reads them with `attributes()` from `@jaldis/spark/server`
//! and native handlers with `RouteContext::attribute`.

use std::collections::BTreeMap;

use serde::Serialize;

use crate::http::Request;

/// The attributes of one request, by name.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Attributes(BTreeMap<String, serde_json::Value>);

impl Attributes {
    pub fn get(&self, name: &str) -> Option<&serde_json::Value> {
        self.0.get(name)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &serde_json::Value)> {
        self.0.iter().map(|(name, value)| (name.as_str(), value))
    }

    pub(crate) fn to_json(&self) -> serde_json::Value {
        serde_json::Value::Object(
            self.0
                .iter()
                .map(|(name, value)| (name.clone(), value.clone()))
                .collect(),
        )
    }
}

/// Set an attribute of `request`, replacing an earlier value of the same
/// name. Fails only when `value` cannot be represented as JSON.
pub fn set(
    request: &mut Request,
    name: impl Into<String>,
    value: impl Serialize,
) -> Result<(), serde_json::Error> {
    let value = serde_json::to_value(value)?;
    request
        .extensions_mut()
        .get_or_insert_default::<Attributes>()
        .0
        .insert(name.into(), value);
    Ok(())
}

/// Remove an attribute set by middleware further out.
pub fn remove(request: &mut Request, name: &str) {
    if let Some(attributes) = request.extensions_mut().get_mut::<Attributes>() {
        attributes.0.remove(name);
    }
}

/// The attributes set for `request` so far.
pub fn of(request: &Request) -> Attributes {
    request
        .extensions()
        .get::<Attributes>()
        .cloned()
        .unwrap_or_default()
}
