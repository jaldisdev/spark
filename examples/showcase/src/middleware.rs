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

use spark::route::{Next, Request, Response, header};

/// The pages under `/language` read the visitor's language as a request
/// dimension, from the `language` cookie and otherwise English.
pub const MATCHER: &[&str] = &["/language/[[...rest]]"];

const LANGUAGES: &[&str] = &["en", "de"];

pub async fn middleware(mut request: Request, next: Next) -> Response {
    let chosen = request
        .headers()
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().strip_prefix("language="))
        .find(|language| LANGUAGES.contains(language))
        .unwrap_or("en")
        .to_owned();
    spark::dimensions::set(&mut request, "language", chosen);
    next.run(request).await
}
