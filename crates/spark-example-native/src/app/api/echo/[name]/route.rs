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

#[derive(serde::Deserialize)]
pub struct Params {
    name: String,
}

#[derive(serde::Serialize)]
pub struct Echo {
    name: String,
    method: String,
    body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    served_by: Option<serde_json::Value>,
}

pub async fn get(request: Request, context: RouteContext<Params>) -> Json<Echo> {
    let language = context.dimension("language").map(str::to_owned);
    let served_by = context.attribute("served-by").cloned();
    Json(Echo {
        name: context.params.name,
        method: request.method().to_string(),
        body: String::new(),
        language,
        served_by,
    })
}

pub async fn post(request: Request, context: RouteContext<Params>) -> Result<Json<Echo>> {
    let method = request.method().to_string();
    let language = context.dimension("language").map(str::to_owned);
    let body = request.into_body().collect().await?;
    Ok(Json(Echo {
        name: context.params.name,
        method,
        body: String::from_utf8_lossy(&body).into_owned(),
        language,
        served_by: None,
    }))
}
