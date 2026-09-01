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

//! The browser bundle and public files, served before any request reaches the
//! application.

use std::path::{Component, Path, PathBuf};

use http::{Method, StatusCode};
use spark_transport::files::{OpenFile, ResolvedRange};
use spark_transport::transport::{HttpResponse, RequestParts, ResponseBody};

/// Files whose names carry a content hash never change under the same URL.
const HASHED_PREFIX: &str = "/assets/";
const IMMUTABLE: &str = "public, max-age=31536000, immutable";
const REVALIDATE: &str = "public, max-age=0, must-revalidate";

#[derive(Debug, Clone)]
pub(crate) struct StaticAssets {
    root: PathBuf,
}

impl StaticAssets {
    pub(crate) fn new(root: &Path) -> std::io::Result<Self> {
        Ok(Self {
            root: root.canonicalize()?,
        })
    }

    /// The response for a file under the root, or `None` when the request is
    /// not for one and should go on to the application.
    pub(crate) async fn serve(&self, parts: &RequestParts) -> Option<HttpResponse> {
        if parts.method != Method::GET && parts.method != Method::HEAD {
            return None;
        }
        let path = self.locate(parts.path())?;
        let file = match OpenFile::open(&path).await {
            Ok(file) => file,
            Err(error) if error.is_not_found() => return None,
            Err(error) => {
                tracing::debug!(%error, "a static file could not be opened");
                return None;
            }
        };

        let cache_control = if parts.path().starts_with(HASHED_PREFIX) {
            IMMUTABLE
        } else {
            REVALIDATE
        };
        let content_type = file.content_type.clone();
        let last_modified = file.last_modified();
        let size = file.size;
        let body = if parts.method == Method::HEAD {
            ResponseBody::Empty
        } else {
            match file.into_body(ResolvedRange::Full { size }).await {
                Ok(body) => ResponseBody::File(body),
                Err(error) => {
                    tracing::error!(%error, "reading a static file failed");
                    return Some(HttpResponse::text(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "Internal Server Error\n",
                    ));
                }
            }
        };
        let mut response = HttpResponse::new(StatusCode::OK, body)
            .with_header("content-type", &content_type)
            .with_header("cache-control", cache_control);
        if parts.method == Method::HEAD {
            // The empty body would otherwise announce a length of zero.
            response = response.with_header("content-length", &size.to_string());
        }
        if let Some(last_modified) = last_modified {
            response = response.with_header("last-modified", &last_modified);
        }
        Some(response)
    }

    /// Map a URL path onto the root. Anything that could climb out of it is
    /// refused outright rather than normalised.
    fn locate(&self, url_path: &str) -> Option<PathBuf> {
        let relative = Path::new(url_path.trim_start_matches('/'));
        if relative.as_os_str().is_empty() {
            return None;
        }
        let only_plain_names = relative
            .components()
            .all(|component| matches!(component, Component::Normal(_)));
        if !only_plain_names || url_path.contains('\0') || url_path.contains('\\') {
            return None;
        }
        Some(self.root.join(relative))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_that_could_escape_the_root_are_refused() {
        let assets = StaticAssets::new(Path::new(env!("CARGO_MANIFEST_DIR"))).expect("exists");
        for path in [
            "/",
            "/../Cargo.toml",
            "/assets/../../x",
            "/./Cargo.toml",
            "/a\\b",
            "/a\0b",
        ] {
            assert_eq!(assets.locate(path), None, "{path:?}");
        }
        assert_eq!(
            assets.locate("/assets/index-abc.js"),
            Some(assets.root.join("assets/index-abc.js"))
        );
    }
}
