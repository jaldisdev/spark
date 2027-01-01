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

use std::collections::BTreeMap;

use serde_json::json;
use spark::route::{Json, Request, RouteContext};

/// URLs of other routes, and what `url_for` refuses.
pub async fn get(_request: Request, context: RouteContext) -> Json<BTreeMap<&'static str, String>> {
    let attempts = [
        ("sum", context.url_for("/api/sum/[a:int]/[b:int]", json!({ "a": 40, "b": 2 }))),
        ("echo", context.url_for("/api/echo/[name]", json!({ "name": "ada l" }))),
        ("itself", context.url_for("/api/links", ())),
        ("missing", context.url_for("/api/echo/[name]", json!({}))),
        ("unknown", context.url_for("/api/links", json!({ "page": 2 }))),
        ("nowhere", context.url_for("/api/nowhere", ())),
        ("other", context.url_for("/api/sum/[a]/[b]", json!({ "a": 1, "b": 2 }))),
    ];
    Json(
        attempts
            .into_iter()
            .map(|(name, attempt)| {
                (name, attempt.unwrap_or_else(|error| format!("refused: {error:?}")))
            })
            .collect(),
    )
}
