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

use spark::route::{Cookie, IntoResponse, Next, Request, Response, header, set_cookie};

/// Only API requests pass through this middleware.
pub const MATCHER: &[&str] = &["/api/[[...rest]]"];

pub async fn middleware(mut request: Request, next: Next) -> Response {
    let language = request
        .headers()
        .get("x-language")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    if let Some(language) = language {
        spark::dimensions::set(&mut request, "language", language);
    }
    if let Err(error) = spark::attributes::set(&mut request, "served-by", "global middleware") {
        tracing::error!(%error, "the attribute could not be set");
    }
    // A cookie for the response and for everything after this.
    let theme = request
        .headers()
        .get("x-set-theme")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    if let Some(theme) = theme
        && let Err(error) = set_cookie(&mut request, Cookie::new("theme", theme))
    {
        return error.into_response();
    }
    if request.headers().contains_key("x-clear-keep")
        && let Err(error) = set_cookie(&mut request, Cookie::removal("keep"))
    {
        return error.into_response();
    }
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert("x-native-global", header::HeaderValue::from_static("yes"));
    response
}
