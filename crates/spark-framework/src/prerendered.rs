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

//! Pages prerendered by `spark build`: rendered once, through the server
//! itself, and served afterwards from files without entering JavaScript.
//!
//! A page opts in with `export const prerender = true` (and
//! `generateStaticParams()` for parameters). The build starts the release's
//! server on a private port, asks it for the pages to prerender, and stores
//! each one twice: as HTML for full loads and as its RSC payload for client
//! navigations, compressed as well.
//!
//! A stored page goes stale when its `revalidate` seconds have passed, or
//! when a tag of the data it showed, or its path, is invalidated. It is then
//! still served while the server renders it again in the background, through
//! its own middleware and application, and replaces the files.

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime};

use http::{HeaderValue, Method, header};
use spark_transport::transport::RequestBody;

use crate::assets::{REVALIDATE, StaticAssets};
use crate::cache::{Invalidations, Stamp, path_tags};
use crate::http::{Connection, Request, Response};

/// Where the build keeps them, in the release directory.
pub const DIRECTORY: &str = "prerendered";
const MANIFEST: &str = "manifest.json";
const PAGES: &str = "pages";
const HOSTS: &str = "hosts";
const HTML: &str = "index.html";
const PAYLOAD: &str = "index.rsc";
/// A page with holes: its static shell, React's postponed state and the
/// cached results the shell was rendered with, which the request resumes.
const SHELL: &str = "shell.json";
/// Marks a prerendering answer that is a shell rather than a whole page.
const SHELL_HEADER: &str = "spark-prerender-shell";
/// Asks for the shell every URL of a route shares, its parameters left holes.
const ROUTE_SHELL_HEADER: &str = "spark-route-shell";
const COMPONENT_TYPE: &str = "text/x-component";
/// What the server answers prerender targets on, while prerendering.
const TARGETS: &str = "/__spark/prerender";
/// The data tags a prerendering render reports with its answer.
const TAGS_HEADER: &str = "spark-prerender-tags";
/// The seconds a prerendered page stays fresh, as the page says.
const REVALIDATE_HEADER: &str = "spark-prerender-revalidate";
const STALE_HEADER: &str = "spark-prerender-stale";
/// How long the browser may keep a payload, in seconds.
const BROWSER_STALE_HEADER: &str = "spark-stale";
/// Brotli quality for pages rendered while serving, where time matters more
/// than the last few bytes; the build uses the best.
const SERVING_QUALITY: u32 = 6;

/// Marks a request the server makes to render a prerendered page again.
#[derive(Debug, Clone, Copy)]
pub(crate) struct RenderingPrerendered;

/// One page of the manifest.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct Stored {
    path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    host: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    revalidate: Option<u64>,
    /// How long browsers may keep its payload, from the cached functions
    /// it rendered with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stale: Option<u64>,
    /// Whether it is stored as a shell, resumed per request, rather than as
    /// a whole page.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    shell: bool,
    /// For the shell every URL of a route shares: the URL it is rendered at.
    /// `path` is then the route's pattern, never a URL a request has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sample: Option<String>,
}

/// A page the application asks to prerender.
#[derive(Debug, Clone, serde::Deserialize)]
struct Target {
    path: String,
    #[serde(default)]
    host: Option<String>,
    /// For the shell every URL of this route shares, rendered at `path`.
    #[serde(default)]
    route: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct PageKey {
    host: Option<String>,
    path: String,
}

#[derive(Debug)]
struct Page {
    stored: Stored,
    stamp: Stamp,
    rendered: SystemTime,
    /// The stored shell, read once: it goes to JavaScript with every request.
    shell: Option<Arc<serde_json::Value>>,
}

/// The prerendered pages of a release.
pub(crate) struct Prerendered {
    root: PathBuf,
    files: StaticAssets,
    pages: Mutex<HashMap<PageKey, Page>>,
    regenerating: Mutex<HashSet<PageKey>>,
    /// Held while the manifest is written, so two writers cannot leave out
    /// each other's page.
    manifest: Mutex<()>,
    invalidations: Arc<Invalidations>,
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
    #[error("reading the rendered page failed: {0}")]
    Body(String),
}

fn io(path: &Path) -> impl FnOnce(std::io::Error) -> PrerenderError {
    let path = path.display().to_string();
    move |source| PrerenderError::Io { path, source }
}

/// The directory of a page's files: `pages/<path>`, or `hosts/<host>/<path>`
/// for a page of a host group.
fn page_directory(root: &Path, host: Option<&str>, path: &str) -> PathBuf {
    let base = match host {
        Some(host) => root.join(HOSTS).join(host),
        None => root.join(PAGES),
    };
    base.join(path.trim_matches('/'))
}

/// Every tag whose invalidation makes the page stale: its data's, and its path's.
fn all_tags(stored: &Stored) -> Vec<String> {
    let mut tags = stored.tags.clone();
    tags.extend(path_tags(&stored.path));
    tags
}

impl Prerendered {
    /// The prerendered pages under `directory`, if the build wrote any.
    /// With `always`, an empty set when it did not, for pages stored later.
    pub(crate) fn load(
        directory: &Path,
        invalidations: Arc<Invalidations>,
        always: bool,
    ) -> Result<Option<Self>, PrerenderError> {
        let manifest = directory.join(MANIFEST);
        let text = match std::fs::read_to_string(&manifest) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && always => {
                std::fs::create_dir_all(directory).map_err(io(directory))?;
                "[]".to_owned()
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(io(&manifest)(error)),
        };
        let stored: Vec<Stored> = serde_json::from_str(&text).map_err(PrerenderError::Targets)?;
        let files = StaticAssets::new(directory).map_err(io(directory))?;
        let root = files.root().to_owned();
        let pages = stored
            .into_iter()
            .map(|stored| {
                let directory = page_directory(&root, stored.host.as_deref(), &stored.path);
                let shell = if stored.shell {
                    let file = directory.join(SHELL);
                    let text = std::fs::read_to_string(&file).map_err(io(&file))?;
                    let value: serde_json::Value =
                        serde_json::from_str(&text).map_err(PrerenderError::Targets)?;
                    Some(Arc::new(value))
                } else {
                    None
                };
                let file = directory.join(if stored.shell { SHELL } else { HTML });
                let rendered = std::fs::metadata(&file)
                    .and_then(|metadata| metadata.modified())
                    .unwrap_or_else(|_| SystemTime::now());
                let key = PageKey {
                    host: stored.host.clone(),
                    path: stored.path.clone(),
                };
                let stamp = invalidations.stamp(&all_tags(&stored));
                Ok((
                    key,
                    Page {
                        stored,
                        stamp,
                        rendered,
                        shell,
                    },
                ))
            })
            .collect::<Result<_, PrerenderError>>()?;
        Ok(Some(Self {
            root,
            files,
            pages: Mutex::new(pages),
            regenerating: Mutex::new(HashSet::new()),
            manifest: Mutex::new(()),
            invalidations,
        }))
    }

    fn pages(&self) -> std::sync::MutexGuard<'_, HashMap<PageKey, Page>> {
        self.pages.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Whether a page is stored under `key`.
    pub(crate) fn has(&self, key: &PageKey) -> bool {
        self.pages()
            .get(key)
            .is_some_and(|page| page.stored.sample.is_none())
    }

    /// The shell every URL of the route `pattern` shares, for a value that
    /// has no page of its own yet, and whether it is stale.
    pub(crate) fn route_shell(
        &self,
        host: Option<String>,
        pattern: &str,
    ) -> Option<(PageKey, Arc<serde_json::Value>, bool)> {
        let key = PageKey {
            host,
            path: pattern.to_owned(),
        };
        let pages = self.pages();
        let page = pages
            .get(&key)
            .filter(|page| page.stored.sample.is_some())?;
        let shell = page.shell.clone()?;
        let stale = self.is_stale(page);
        drop(pages);
        Some((key, shell, stale))
    }

    /// The key a page for `request` is stored under, whether or not it is.
    /// `host` is the request's host when the route belongs to a host group.
    pub(crate) fn key_for(&self, request: &Request, host: Option<String>) -> Option<PageKey> {
        if request.method() != Method::GET && request.method() != Method::HEAD {
            return None;
        }
        let path = request.uri().path();
        let path = if path.len() > 1 {
            path.trim_end_matches('/')
        } else {
            path
        };
        Some(PageKey {
            host,
            path: path.to_owned(),
        })
    }

    /// The stored page for `request`: its HTML, or its payload for a client
    /// navigation, and whether it is stale. The query plays no part: a
    /// prerendered page has none.
    pub(crate) async fn serve(&self, request: &Request, key: &PageKey) -> Option<(Response, bool)> {
        let (stale, browser_stale) = {
            let pages = self.pages();
            let page = pages.get(key).filter(|page| page.shell.is_none())?;
            (self.is_stale(page), page.stored.stale)
        };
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
        let file = page_directory(&self.root, key.host.as_deref(), &key.path).join(name);
        let mut response = self
            .files
            .serve_file(request, &file, REVALIDATE, Some(content_type))
            .await?;
        response
            .headers_mut()
            .append(header::VARY, HeaderValue::from_static("accept"));
        if wants_payload && let Some(seconds) = browser_stale {
            response
                .headers_mut()
                .insert(BROWSER_STALE_HEADER, HeaderValue::from(seconds));
        }
        Some((response, stale))
    }

    /// Whether a stored page should be rendered again: its `revalidate`
    /// seconds have passed, or a tag of its data or its path was invalidated.
    fn is_stale(&self, page: &Page) -> bool {
        let expired = page.stored.revalidate.is_some_and(|seconds| {
            page.rendered
                .elapsed()
                .is_ok_and(|age| age >= Duration::from_secs(seconds))
        });
        expired || self.invalidations.stamp(&all_tags(&page.stored)) != page.stamp
    }

    /// The stored shell of `key`, for a page resumed per request, and whether
    /// it is stale. A stale shell is still used while it is rendered again.
    pub(crate) fn shell(&self, key: &PageKey) -> Option<(Arc<serde_json::Value>, bool)> {
        let pages = self.pages();
        let page = pages.get(key).filter(|page| page.stored.sample.is_none())?;
        let shell = page.shell.clone()?;
        Some((shell, self.is_stale(page)))
    }

    /// Whether this caller is the one to render `key` again; nobody else is
    /// at the moment.
    pub(crate) fn claim(&self, key: &PageKey) -> bool {
        self.regenerating
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(key.clone())
    }

    /// Render `key` again with `render` (the server's own request chain)
    /// and replace its files. On failure the old page stays, and is tried
    /// again on a later request.
    pub(crate) async fn regenerate<F, Fut>(&self, key: PageKey, render: F)
    where
        F: Fn(Request) -> Fut,
        Fut: Future<Output = Response>,
    {
        if let Err(error) = self.render_again(&key, render).await {
            tracing::error!(%error, path = key.path, host = key.host, "a prerendered page could not be rendered again; the old one stays");
        }
        self.regenerating
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&key);
    }

    async fn render_again<F, Fut>(&self, key: &PageKey, render: F) -> Result<(), PrerenderError>
    where
        F: Fn(Request) -> Fut,
        Fut: Future<Output = Response>,
    {
        // A page not stored yet starts out with nothing known about it.
        let previous = self
            .pages()
            .get(key)
            .map(|page| page.stored.clone())
            .unwrap_or_else(|| Stored {
                path: key.path.clone(),
                host: key.host.clone(),
                tags: Vec::new(),
                revalidate: None,
                stale: None,
                shell: false,
                sample: None,
            });
        // Versions as they are before rendering: an invalidation arriving
        // meanwhile must leave the new page stale.
        let before = self.invalidations.stamp(&all_tags(&previous));
        let mut bodies = Vec::new();
        let mut reported = None;
        for (name, accept) in [(HTML, "text/html"), (PAYLOAD, COMPONENT_TYPE)] {
            let mut request = http::Request::new(RequestBody::Empty);
            // A route's shared shell is rendered at the URL it was built at.
            *request.uri_mut() = previous
                .sample
                .as_deref()
                .unwrap_or(&key.path)
                .parse()
                .map_err(|error: http::uri::InvalidUri| PrerenderError::Body(error.to_string()))?;
            if previous.sample.is_some() {
                request
                    .headers_mut()
                    .insert(ROUTE_SHELL_HEADER, HeaderValue::from_static("1"));
            }
            let host = key.host.as_deref().unwrap_or("localhost");
            if let Ok(value) = HeaderValue::from_str(host) {
                request.headers_mut().insert(header::HOST, value);
            }
            request
                .headers_mut()
                .insert(header::ACCEPT, HeaderValue::from_static(accept));
            request.extensions_mut().insert(Connection {
                secure: false,
                client: None,
                server: None,
            });
            request.extensions_mut().insert(RenderingPrerendered);
            let response = render(request).await;
            let status = response.status();
            let shell = name == HTML && response.headers().contains_key(SHELL_HEADER);
            if reported.is_none() {
                reported = Some(reported_by(response.headers(), &previous));
            }
            let body = response
                .into_body()
                .collect()
                .await
                .map_err(|error| PrerenderError::Body(error.to_string()))?;
            if status != http::StatusCode::OK {
                return Err(PrerenderError::Failed {
                    path: key.path.clone(),
                    status,
                    body: String::from_utf8_lossy(&body).into_owned(),
                });
            }
            if shell {
                bodies.push((SHELL, body));
                break;
            }
            bodies.push((name, body));
        }
        let directory = page_directory(&self.root, key.host.as_deref(), &key.path);
        let mut shell = None;
        for (name, body) in &bodies {
            if *name == SHELL {
                let value: serde_json::Value =
                    serde_json::from_slice(body).map_err(PrerenderError::Targets)?;
                write_atomically(&directory.join(SHELL), body)?;
                shell = Some(Arc::new(value));
            } else {
                write_page(&directory.join(name), body, SERVING_QUALITY)?;
            }
        }
        let mut stored = reported.unwrap_or(previous.clone());
        stored.shell = shell.is_some();
        let stamp = if self.invalidations.stamp(&all_tags(&previous)) == before {
            self.invalidations.stamp(&all_tags(&stored))
        } else {
            Stamp::default()
        };
        self.pages().insert(
            key.clone(),
            Page {
                stored,
                stamp,
                rendered: SystemTime::now(),
                shell,
            },
        );
        self.write_manifest()?;
        tracing::info!(
            path = key.path,
            host = key.host,
            "rendered a prerendered page again"
        );
        Ok(())
    }

    /// Record every stored page in the manifest, so a restart finds the pages
    /// stored or rendered again since the build.
    fn write_manifest(&self) -> Result<(), PrerenderError> {
        let _writing = self.manifest.lock().unwrap_or_else(PoisonError::into_inner);
        let mut stored: Vec<Stored> = self
            .pages()
            .values()
            .map(|page| page.stored.clone())
            .collect();
        stored.sort_by(|left, right| (&left.host, &left.path).cmp(&(&right.host, &right.path)));
        let text = serde_json::to_vec_pretty(&stored).map_err(PrerenderError::Targets)?;
        write_atomically(&self.root.join(MANIFEST), &text)
    }
}

/// The page as a prerendering render described it: the data tags it showed
/// and how long it stays fresh.
fn reported_by(headers: &http::HeaderMap, previous: &Stored) -> Stored {
    let tags = headers
        .get(TAGS_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| serde_json::from_str::<Vec<String>>(value).ok())
        .unwrap_or_default();
    let number = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse().ok())
    };
    Stored {
        path: previous.path.clone(),
        host: previous.host.clone(),
        tags,
        revalidate: number(REVALIDATE_HEADER),
        stale: number(STALE_HEADER),
        shell: previous.shell,
        sample: previous.sample.clone(),
    }
}

/// Write `body` to `file`, replacing the old one at once.
fn write_atomically(file: &Path, body: &[u8]) -> Result<(), PrerenderError> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(io(parent))?;
    }
    let mut temporary = file.as_os_str().to_owned();
    temporary.push(".new");
    let temporary = PathBuf::from(temporary);
    std::fs::write(&temporary, body).map_err(io(&temporary))?;
    std::fs::rename(&temporary, file).map_err(io(file))
}

/// Write `body` to `file` with its compressed versions beside it, each
/// replacing the old one at once.
fn write_page(file: &Path, body: &[u8], quality: u32) -> Result<(), PrerenderError> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(io(parent))?;
    }
    let with = |extension: &str| {
        let mut name = file.as_os_str().to_owned();
        name.push(extension);
        PathBuf::from(name)
    };
    let mut brotli = Vec::new();
    {
        let mut writer = brotli::CompressorWriter::new(&mut brotli, 4096, quality, 22);
        writer.write_all(body).map_err(io(file))?;
    }
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    gzip.write_all(body).map_err(io(file))?;
    let gzip = gzip.finish().map_err(io(file))?;
    for (target, content) in [
        (with(".br"), brotli.as_slice()),
        (with(".gz"), gzip.as_slice()),
        (file.to_owned(), body),
    ] {
        let temporary = with(&format!(".{}.tmp", std::process::id()));
        std::fs::write(&temporary, content).map_err(io(&temporary))?;
        std::fs::rename(&temporary, &target).map_err(io(&target))?;
    }
    Ok(())
}

/// Render the pages the server at `origin`, under `base_path`, lists into `directory`.
pub async fn render_all(
    origin: &str,
    base_path: &str,
    directory: &Path,
) -> Result<Vec<String>, PrerenderError> {
    let client = reqwest::Client::builder()
        .tls_backend_preconfigured(crate::images::tls_config())
        .build()?;
    let targets = client
        .get(format!("{origin}{base_path}{TARGETS}"))
        .send()
        .await?;
    let status = targets.status();
    let text = targets.text().await?;
    if !status.is_success() {
        return Err(PrerenderError::Failed {
            path: TARGETS.to_owned(),
            status,
            body: text,
        });
    }
    let targets: Vec<Target> = serde_json::from_str(&text).map_err(PrerenderError::Targets)?;
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    std::fs::create_dir_all(directory).map_err(io(directory))?;
    let mut manifest = Vec::new();
    let mut names = Vec::new();
    for target in targets {
        let page_files = page_directory(directory, target.host.as_deref(), &target.path);
        let mut stored = Stored {
            path: target.path.clone(),
            host: target.host.clone(),
            tags: Vec::new(),
            revalidate: None,
            stale: None,
            shell: false,
            sample: None,
        };
        // Under a base path, the root is the base path itself: with its slash,
        // it would be redirected there.
        let url = if target.path == "/" && !base_path.is_empty() {
            format!("{origin}{base_path}")
        } else {
            format!("{origin}{base_path}{}", target.path)
        };
        if let Some(route) = &target.route {
            let mut request = client
                .get(&url)
                .header(header::ACCEPT, "text/html")
                .header(ROUTE_SHELL_HEADER, "1");
            if let Some(host) = &target.host {
                request = request.header(header::HOST, host);
            }
            let response = request.send().await?;
            let status = response.status();
            let headers = response.headers().clone();
            let body = response.bytes().await?;
            if status == http::StatusCode::OK && headers.contains_key(SHELL_HEADER) {
                let stored = reported_by(
                    &headers,
                    &Stored {
                        path: route.clone(),
                        shell: true,
                        sample: Some(target.path.clone()),
                        ..stored
                    },
                );
                let files = page_directory(directory, target.host.as_deref(), route);
                std::fs::create_dir_all(&files).map_err(io(&files))?;
                let file = files.join(SHELL);
                std::fs::write(&file, &body).map_err(io(&file))?;
                manifest.push(stored);
            } else if status != http::StatusCode::NO_CONTENT {
                tracing::warn!(
                    route,
                    %status,
                    "the shell the URLs of a route share could not be rendered; values not listed render whole"
                );
            }
            continue;
        }
        for (name, accept) in [(HTML, "text/html"), (PAYLOAD, COMPONENT_TYPE)] {
            let mut request = client.get(&url).header(header::ACCEPT, accept);
            if let Some(host) = &target.host {
                request = request.header(header::HOST, host);
            }
            let response = request.send().await?;
            let status = response.status();
            let shell = name == HTML && response.headers().contains_key(SHELL_HEADER);
            if name == HTML {
                stored = reported_by(response.headers(), &stored);
            }
            let body = response.bytes().await?;
            if status != http::StatusCode::OK {
                return Err(PrerenderError::Failed {
                    path: target.path.clone(),
                    status,
                    body: String::from_utf8_lossy(&body).into_owned(),
                });
            }
            if shell {
                // Navigations to a page with holes render per request: there
                // is no payload to keep.
                std::fs::create_dir_all(&page_files).map_err(io(&page_files))?;
                let file = page_files.join(SHELL);
                std::fs::write(&file, &body).map_err(io(&file))?;
                stored.shell = true;
                break;
            }
            write_page(&page_files.join(name), &body, 11)?;
        }
        names.push(match &target.host {
            Some(host) => format!("{host}{}", target.path),
            None => target.path.clone(),
        });
        manifest.push(stored);
    }
    let file = directory.join(MANIFEST);
    let text = serde_json::to_string_pretty(&manifest).map_err(PrerenderError::Targets)?;
    std::fs::write(&file, text).map_err(io(&file))?;
    Ok(names)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used)]

    use super::*;

    fn stored_key(
        prerendered: &Prerendered,
        request: &Request,
        host: Option<String>,
    ) -> Option<PageKey> {
        prerendered
            .key_for(request, host)
            .filter(|key| prerendered.has(key))
    }

    fn get(path: &str) -> Request {
        let mut request = http::Request::new(RequestBody::Empty);
        *request.uri_mut() = path.parse().expect("a path");
        request
    }

    #[tokio::test]
    async fn a_page_stored_while_serving_is_still_there_after_a_restart() {
        let directory = tempfile::tempdir().expect("a directory");
        let invalidations = Invalidations::start(spark_kv::Kv::memory())
            .await
            .expect("started");
        let prerendered = Prerendered::load(directory.path(), Arc::clone(&invalidations), true)
            .expect("loaded")
            .expect("an empty set");
        let key = prerendered
            .key_for(&get("/posts/later"), None)
            .expect("a key");
        assert!(!prerendered.has(&key));
        prerendered
            .regenerate(key.clone(), |request| async move {
                let body = if request
                    .headers()
                    .get(header::ACCEPT)
                    .is_some_and(|accept| accept.as_bytes() == COMPONENT_TYPE.as_bytes())
                {
                    "payload"
                } else {
                    "<p>later</p>"
                };
                crate::http::text(http::StatusCode::OK, body)
            })
            .await;
        assert!(prerendered.has(&key));

        let restarted = Prerendered::load(directory.path(), invalidations, false)
            .expect("loaded")
            .expect("pages");
        assert!(restarted.has(&key));
    }

    #[tokio::test]
    async fn pages_go_stale_with_their_tags_and_their_path() {
        let directory = tempfile::tempdir().expect("a directory");
        let stored = vec![
            Stored {
                path: "/news".to_owned(),
                host: None,
                tags: vec!["news".to_owned()],
                revalidate: None,
                stale: None,
                shell: false,
                sample: None,
            },
            Stored {
                path: "/".to_owned(),
                host: Some("docs.example".to_owned()),
                tags: Vec::new(),
                revalidate: Some(3600),
                stale: None,
                shell: false,
                sample: None,
            },
        ];
        for page in &stored {
            let files = page_directory(directory.path(), page.host.as_deref(), &page.path);
            write_page(&files.join(HTML), b"<p>page</p>", 1).expect("written");
            write_page(&files.join(PAYLOAD), b"0:null\n", 1).expect("written");
        }
        std::fs::write(
            directory.path().join(MANIFEST),
            serde_json::to_string(&stored).expect("encoded"),
        )
        .expect("written");
        let invalidations = Invalidations::start(spark_kv::Kv::memory())
            .await
            .expect("started");
        let prerendered = Prerendered::load(directory.path(), Arc::clone(&invalidations), false)
            .expect("readable")
            .expect("present");

        let news = stored_key(&prerendered, &get("/news/"), None).expect("stored");
        let (response, stale) = prerendered
            .serve(&get("/news"), &news)
            .await
            .expect("served");
        assert_eq!(response.status(), 200);
        assert!(!stale);
        assert!(
            stored_key(&prerendered, &get("/"), None).is_none(),
            "the host group's page is not the page for other hosts"
        );
        assert!(stored_key(&prerendered, &get("/"), Some("docs.example".to_owned())).is_some());

        invalidations
            .invalidate(&["news".to_owned()])
            .await
            .expect("invalidated");
        assert!(
            prerendered
                .serve(&get("/news"), &news)
                .await
                .expect("served")
                .1
        );

        let (_, docs_stale) = prerendered
            .serve(
                &get("/"),
                &stored_key(&prerendered, &get("/"), Some("docs.example".to_owned()))
                    .expect("stored"),
            )
            .await
            .expect("served");
        assert!(!docs_stale, "an hour has not passed");
        invalidations
            .invalidate(&[crate::cache::revalidated_path_tag("/", false)])
            .await
            .expect("invalidated");
        let key =
            stored_key(&prerendered, &get("/"), Some("docs.example".to_owned())).expect("stored");
        assert!(prerendered.serve(&get("/"), &key).await.expect("served").1);
        assert!(prerendered.claim(&key));
        assert!(!prerendered.claim(&key), "one render again at a time");
    }
}
