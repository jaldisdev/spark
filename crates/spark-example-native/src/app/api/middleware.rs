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

use spark::route::{Next, Request, Response, RouteContext, StatusCode, header};

/// Wraps every route under /api, native or JavaScript, with its parameters.
pub async fn middleware(request: Request, context: RouteContext, next: Next) -> Response {
    if request.headers().contains_key("x-block") {
        let mut blocked = spark::http::text(StatusCode::FORBIDDEN, "blocked by api/middleware.rs\n");
        blocked
            .headers_mut()
            .insert("x-blocked", header::HeaderValue::from_static("yes"));
        return blocked;
    }
    let a = context.params.get::<i64>("a").ok();
    let mut response = next.run(request).await;
    if let Some(value) = a.and_then(|a| header::HeaderValue::from_str(&a.to_string()).ok()) {
        response.headers_mut().insert("x-param-a", value);
    }
    response
        .headers_mut()
        .insert("x-api-scope", header::HeaderValue::from_static("yes"));
    response
}
