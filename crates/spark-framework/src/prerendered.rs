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

//! Pages prerendered by `spark build`: rendered once, through the server
//! itself, and served afterwards from files without entering JavaScript.
//!
//! A page opts in with `export const prerender = true` (and
//! `generateStaticParams()` for parameters). The build starts the release's
//! server on a private port, asks it for the pages to prerender, and stores
//! each one twice: as HTML for full loads and as its RSC payload for client
//! navigations, compressed as well.

use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};

use http::{HeaderValue, Method, header};

use crate::assets::{REVALIDATE, StaticAssets};
use crate::http::{Request, Response};

/// Where the build keeps them, in the release directory.
pub const DIRECTORY: &str = "prerendered";
const MANIFEST: &str = "manifest.json";
const HTML: &str = "index.html";
const PAYLOAD: &str = "index.rsc";
const COMPONENT_TYPE: &str = "text/x-component";
/// What the server answers prerender targets on, while prerendering.
const TARGETS: &str = "/__spark/prerender";

/// The prerendered pages of a release.
#[derive(Debug, Clone)]
pub(crate) struct Prerendered {
    files: StaticAssets,
    pages: HashSet<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum PrerenderError {
    #[error("{path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("{path} answered {status} while prerendering:\n{body}")]
    Failed {
        path: String,
        status: http::StatusCode,
        body: String,
    },
    #[error("the prerendering server could not be reached: {0}")]
    Request(#[from] reqwest::Error),
    #[error("the list of pages to prerender is unreadable: {0}")]
    Targets(serde_json::Error),
}

fn io(path: &Path) -> impl FnOnce(std::io::Error) -> PrerenderError {
    let path = path.display().to_string();
    move |source| PrerenderError::Io { path, source }
}

/// The directory of a page's files: `/` is the top, `/blog/1` is `blog/1`.
fn page_directory(root: &Path, page: &str) -> PathBuf {
    root.join(page.trim_matches('/'))
}

impl Prerendered {
    /// The prerendered pages under `directory`, if the build wrote any.
    pub(crate) fn load(directory: &Path) -> Result<Option<Self>, PrerenderError> {
        let manifest = directory.join(MANIFEST);
        let text = match std::fs::read_to_string(&manifest) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(io(&manifest)(error)),
        };
        let pages: Vec<String> = serde_json::from_str(&text).map_err(PrerenderError::Targets)?;
        let files = StaticAssets::new(directory).map_err(io(directory))?;
        Ok(Some(Self {
            files,
            pages: pages.into_iter().collect(),
        }))
    }

    /// The stored page for `request`: its HTML, or its payload for a client
    /// navigation. The query plays no part: a prerendered page has none.
    pub(crate) async fn serve(&self, request: &Request) -> Option<Response> {
        if request.method() != Method::GET && request.method() != Method::HEAD {
            return None;
        }
        let path = request.uri().path();
        let page = if path.len() > 1 {
            path.trim_end_matches('/')
        } else {
            path
        };
        if !self.pages.contains(page) {
            return None;
        }
        let wants_payload = request
            .headers()
            .get(header::ACCEPT)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|accept| accept.contains(COMPONENT_TYPE));
        let (name, content_type) = if wants_payload {
            (PAYLOAD, "text/x-component;charset=utf-8")
        } else {
            (HTML, "text/html;charset=utf-8")
        };
        let file = page_directory(self.files.root(), page).join(name);
        let mut response = self
            .files
            .serve_file(request, &file, REVALIDATE, Some(content_type))
            .await?;
        response
            .headers_mut()
            .append(header::VARY, HeaderValue::from_static("accept"));
        Some(response)
    }
}

/// Render the pages the server at `base` lists into `directory`.
pub async fn render_all(base: &str, directory: &Path) -> Result<Vec<String>, PrerenderError> {
    let client = reqwest::Client::builder()
        .tls_backend_preconfigured(crate::images::tls_config())
        .build()?;
    let targets = client.get(format!("{base}{TARGETS}")).send().await?;
    let status = targets.status();
    let text = targets.text().await?;
    if !status.is_success() {
        return Err(PrerenderError::Failed {
            path: TARGETS.to_owned(),
            status,
            body: text,
        });
    }
    let pages: Vec<String> = serde_json::from_str(&text).map_err(PrerenderError::Targets)?;
    if pages.is_empty() {
        return Ok(pages);
    }
    std::fs::create_dir_all(directory).map_err(io(directory))?;
    for page in &pages {
        let target = page_directory(directory, page);
        std::fs::create_dir_all(&target).map_err(io(&target))?;
        for (name, accept) in [(HTML, "text/html"), (PAYLOAD, COMPONENT_TYPE)] {
            let response = client
                .get(format!("{base}{page}"))
                .header(header::ACCEPT, accept)
                .send()
                .await?;
            let status = response.status();
            let body = response.bytes().await?;
            if status != http::StatusCode::OK {
                return Err(PrerenderError::Failed {
                    path: page.clone(),
                    status,
                    body: String::from_utf8_lossy(&body).into_owned(),
                });
            }
            let file = target.join(name);
            std::fs::write(&file, &body).map_err(io(&file))?;
            compress(&file, &body)?;
        }
    }
    let manifest = directory.join(MANIFEST);
    let text = serde_json::to_string_pretty(&pages).map_err(PrerenderError::Targets)?;
    std::fs::write(&manifest, text).map_err(io(&manifest))?;
    Ok(pages)
}

/// Brotli and gzip versions beside `file`, as the build writes them for
/// static files.
fn compress(file: &Path, body: &[u8]) -> Result<(), PrerenderError> {
    let with = |extension: &str| {
        let mut name = file.as_os_str().to_owned();
        name.push(".");
        name.push(extension);
        PathBuf::from(name)
    };
    let mut brotli = Vec::new();
    {
        let mut writer = brotli::CompressorWriter::new(&mut brotli, 4096, 11, 22);
        writer.write_all(body).map_err(io(file))?;
    }
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    gzip.write_all(body).map_err(io(file))?;
    let gzip = gzip.finish().map_err(io(file))?;
    for (extension, compressed) in [("br", brotli), ("gz", gzip)] {
        let path = with(extension);
        std::fs::write(&path, compressed).map_err(io(&path))?;
    }
    Ok(())
}
