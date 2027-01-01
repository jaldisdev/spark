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

use spark::route::{Json, Request, Result, RouteContext};

#[derive(serde::Serialize)]
pub struct Stats {
    visits: u64,
    answered_by: &'static str,
}

/// Read the visit counter the /visits page keeps, without entering JavaScript.
pub async fn get(_request: Request, context: RouteContext) -> Result<Json<Stats>> {
    let stored = context.kv().get("visits").await?;
    let visits = stored
        .and_then(|value| std::str::from_utf8(&value).ok()?.parse().ok())
        .unwrap_or(0);
    Ok(Json(Stats { visits, answered_by: "rust" }))
}
