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

//! The request pipeline: Rust middleware, then the configured headers,
//! redirects and rewrites, static files, native routes and finally the
//! application's server handler.

use std::collections::BTreeMap;
use std::sync::Arc;

use bytes::Bytes;
use http::StatusCode;
use spark_runtime::{BridgeRequest, HandlerError, PendingResponse, RuntimePool};
use spark_transport::streaming;
use spark_transport::transport::{Dispatch, HttpRequest, HttpResponse};
use tokio::sync::mpsc;
use tracing::Instrument as _;

use crate::assets::StaticAssets;
use crate::compression;
use crate::config::ActionsConfig;
use crate::cookie::PendingCookies;
use crate::http::{self as spark_http, Body, Connection, Request, RequestBody, Response};
use crate::images::{IMAGE_PATH, ImageService};
use crate::metrics;
use crate::middleware::{BoxFuture, Middleware, Next, Terminal};
use crate::prerendered::{PageKey, Prerendered, RenderingPrerendered};
use crate::route::Bound;
use crate::route::{Native, Shared};
use crate::routes::{NativeRoutes, Routed};
use crate::rules::{Facts, MiddlewareMatchers, Phase, Rules, host_of};
use spark_router::manifest::FileKind;
use spark_router::resolve::Resolver;
use spark_router::resolve::{Leaf, Plan, PlanNode, PlanSlot};

/// How many request body chunks may wait for the handler to pull them.
const REQUEST_CHANNEL_DEPTH: usize = 4;

/// What the client router asks for when it navigates.
const COMPONENT_TYPE: &str = "text/x-component";

/// The path of the page the browser shows behind any intercepting route.
const FROM_HEADER: &str = "spark-from";

/// How many response chunks may wait for the connection to write them.
const RESPONSE_CHANNEL_DEPTH: usize = 16;

/// The build of the browser code a navigation or action comes from.
pub(crate) const BUILD_HEADER: &str = "spark-build";

/// Everything a request passes through, shared by all connections.
#[derive(Clone)]
pub(crate) struct Pipeline {
    chain: Arc<Chain>,
    /// The path the application is served under; empty at the root.
    base_path: Arc<str>,
}

/// The Rust middleware and the application they end in: what one request
/// goes through.
pub(crate) struct Chain {
    middleware: Arc<[Arc<dyn Middleware>]>,
    terminal: Arc<dyn Terminal>,
    /// Attached to every request, so middleware reaches the application's
    /// state and store (`spark::route::state`).
    shared: Shared,
}

impl Chain {
    pub(crate) async fn run(&self, mut request: Request) -> Response {
        request.extensions_mut().insert(self.shared.clone());
        let cookies = PendingCookies::default();
        request.extensions_mut().insert(cookies.clone());
        let mut response = Next::start(Arc::clone(&self.middleware), Arc::clone(&self.terminal))
            .run(request)
            .await;
        cookies.apply(&mut response);
        response
    }
}

impl Pipeline {
    pub(crate) fn new(
        middleware: Vec<Arc<dyn Middleware>>,
        application: Application,
        base_path: &str,
    ) -> Self {
        let shared = application.shared.clone();
        let application = Arc::new(application);
        let chain = Arc::new(Chain {
            middleware: middleware.into(),
            terminal: Arc::new(Entry(Arc::clone(&application))),
            shared,
        });
        // The application renders prerendered pages again through the whole
        // chain, as a request would; it holds it weakly, as it is inside it.
        if application.chain.set(Arc::downgrade(&chain)).is_err() {
            tracing::error!("the request chain was set twice");
        }
        Self {
            chain,
            base_path: base_path.into(),
        }
    }

    /// Answer what never reaches the application: a path with a trailing
    /// slash, and a path outside the base path. Otherwise take the base
    /// path off, so everything after sees the application's own paths.
    fn admit(&self, request: &mut Request) -> Option<Response> {
        if let Some(location) = without_trailing_slash(request.uri()) {
            let mut response = http::Response::new(Body::Empty);
            *response.status_mut() = StatusCode::PERMANENT_REDIRECT;
            match http::HeaderValue::from_str(&location) {
                Ok(location) => {
                    response
                        .headers_mut()
                        .insert(http::header::LOCATION, location);
                }
                Err(error) => {
                    tracing::error!(%error, location, "the path without its trailing slash is not a valid location");
                    return Some(spark_http::text(StatusCode::BAD_REQUEST, "Bad Request\n"));
                }
            }
            spark_http::label(&mut response, "redirect");
            return Some(response);
        }
        if self.base_path.is_empty() {
            return None;
        }
        let inside = request
            .uri()
            .path()
            .strip_prefix(&*self.base_path)
            .filter(|rest| rest.is_empty() || rest.starts_with('/'))
            .map(|rest| if rest.is_empty() { "/" } else { rest });
        let Some(path) = inside else {
            return Some(spark_http::text(StatusCode::NOT_FOUND, "Not Found\n"));
        };
        let target = match request.uri().query() {
            Some(query) => format!("{path}?{query}"),
            None => path.to_owned(),
        };
        let mut parts = request.uri().clone().into_parts();
        let replaced = http::uri::PathAndQuery::try_from(target.as_str())
            .map_err(|error| error.to_string())
            .and_then(|path_and_query| {
                parts.path_and_query = Some(path_and_query);
                http::Uri::from_parts(parts).map_err(|error| error.to_string())
            });
        match replaced {
            Ok(uri) => {
                *request.uri_mut() = uri;
                None
            }
            Err(reason) => {
                tracing::error!(
                    target,
                    "the path inside the base path is not a valid URI: {reason}"
                );
                Some(spark_http::text(StatusCode::BAD_REQUEST, "Bad Request\n"))
            }
        }
    }

    /// Put the base path in front of a `Location` the application gave as a
    /// path of its own.
    fn locate(&self, response: &mut Response) {
        if self.base_path.is_empty() {
            return;
        }
        let Some(location) = response
            .headers()
            .get(http::header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .filter(|location| location.starts_with('/') && !location.starts_with("//"))
        else {
            return;
        };
        // The application's root is the base path itself, without a slash
        // the redirect for trailing slashes would take off again.
        let rest = if location == "/" || location.starts_with("/?") || location.starts_with("/#") {
            location.strip_prefix('/').unwrap_or(location)
        } else {
            location
        };
        match http::HeaderValue::from_str(&format!("{}{rest}", self.base_path)) {
            Ok(value) => {
                response.headers_mut().insert(http::header::LOCATION, value);
            }
            Err(error) => {
                tracing::error!(%error, location, "the location under the base path is not a valid header");
            }
        }
    }
}

/// Where a path with trailing slashes redirects to: the same path without
/// them, keeping the query.
fn without_trailing_slash(uri: &http::Uri) -> Option<String> {
    let path = uri.path();
    if path.len() <= 1 || !path.ends_with('/') {
        return None;
    }
    let trimmed = path.trim_end_matches('/');
    // Browsers read `//host` and `/\host` in a `Location` as another site.
    if trimmed.starts_with("//") || trimmed.starts_with("/\\") {
        return None;
    }
    let trimmed = if trimmed.is_empty() { "/" } else { trimmed };
    Some(match uri.query() {
        Some(query) => format!("{trimmed}?{query}"),
        None => trimmed.to_owned(),
    })
}

impl Dispatch for Pipeline {
    async fn handle_http(&self, request: HttpRequest) -> HttpResponse {
        let mut request = spark_http::from_transport(request);
        let span = tracing::info_span!(
            "request",
            method = %request.method(),
            path = request.uri().path(),
            route = tracing::field::Empty,
            status = tracing::field::Empty,
            trace_id = tracing::field::Empty,
        );
        // A caller's W3C trace context ties this request's logs to its trace.
        if let Some(trace_id) = request
            .headers()
            .get("traceparent")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split('-').nth(1))
        {
            span.record("trace_id", trace_id);
        }
        let method = request.method().clone();
        let encodings = compression::accepted(request.headers());
        let response = match self.admit(&mut request) {
            Some(response) => response,
            None => {
                let mut response = self.chain.run(request).instrument(span.clone()).await;
                self.locate(&mut response);
                response
            }
        };
        span.record("status", response.status().as_u16());
        let response = compression::compress(&method, &encodings, response);
        spark_http::into_transport(response)
    }
}

/// Pages for the failures the application cannot render itself, written at
/// build time from each route tree's `global-error`.
#[derive(Clone, Default)]
pub(crate) struct ErrorPages {
    /// By the directory of the tree's root: empty without configured hosts.
    trees: BTreeMap<String, TreeErrorPages>,
}

#[derive(Clone, Default)]
pub(crate) struct TreeErrorPages {
    internal: Option<Bytes>,
    unavailable: Option<Bytes>,
}

static NO_ERROR_PAGES: TreeErrorPages = TreeErrorPages {
    internal: None,
    unavailable: None,
};

impl ErrorPages {
    /// Load `500.html` and `503.html` from `directory` for a single tree, and
    /// from its subdirectories for the trees of configured hosts; any may be
    /// absent.
    pub(crate) fn load(directory: &std::path::Path) -> std::io::Result<Self> {
        fn read(directory: &std::path::Path) -> std::io::Result<TreeErrorPages> {
            let read = |name: &str| match std::fs::read(directory.join(name)) {
                Ok(content) => Ok(Some(Bytes::from(content))),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(error),
            };
            Ok(TreeErrorPages {
                internal: read("500.html")?,
                unavailable: read("503.html")?,
            })
        }
        let mut trees = BTreeMap::from([(String::new(), read(directory)?)]);
        let entries = match std::fs::read_dir(directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Self { trees });
            }
            Err(error) => return Err(error),
        };
        for entry in entries {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                let name = entry.file_name().to_string_lossy().into_owned();
                trees.insert(name, read(&entry.path())?);
            }
        }
        Ok(Self { trees })
    }

    fn of(&self, tree: &str) -> &TreeErrorPages {
        self.trees.get(tree).unwrap_or(&NO_ERROR_PAGES)
    }
}

impl TreeErrorPages {
    fn response(&self, status: StatusCode) -> Response {
        let page = if status == StatusCode::SERVICE_UNAVAILABLE {
            &self.unavailable
        } else {
            &self.internal
        };
        let Some(page) = page else {
            return spark_http::text(
                status,
                format!("{}\n", status.canonical_reason().unwrap_or("Error")),
            );
        };
        let mut response = http::Response::new(Body::Bytes(page.clone()));
        *response.status_mut() = status;
        response.headers_mut().insert(
            http::header::CONTENT_TYPE,
            http::HeaderValue::from_static("text/html; charset=utf-8"),
        );
        response
    }
}

/// Everything inside the Rust middleware.
pub(crate) struct Application {
    pub(crate) errors: ErrorPages,
    pub(crate) assets: Option<StaticAssets>,
    pub(crate) images: Option<Arc<ImageService>>,
    pub(crate) prerendered: Option<Arc<Prerendered>>,
    /// The chain this application ends, for rendering pages again.
    pub(crate) chain: std::sync::OnceLock<std::sync::Weak<Chain>>,
    /// Set while `spark build` prerenders through this server.
    pub(crate) prerendering: bool,
    /// Whether answers for prerendered pages say how they were served (`spark-cache`).
    pub(crate) cache_header: bool,
    /// Whether every page is prerendered as a static shell (`cacheComponents`).
    pub(crate) cache_components: bool,
    /// Which requests may run server actions.
    pub(crate) actions: ActionsConfig,
    /// The build of the browser code this server sends; `None` in development.
    pub(crate) build_id: Option<String>,
    pub(crate) routes: NativeRoutes,
    /// The application's route tree, when its bundle lists route files.
    pub(crate) resolver: Option<Arc<Resolver>>,
    pub(crate) rules: Rules,
    /// The application's global JavaScript middleware, by position.
    pub(crate) middleware_matchers: MiddlewareMatchers,
    /// The `route.rs` handlers compiled into the server.
    pub(crate) native: Native,
    pub(crate) shared: Shared,
    pub(crate) pool: Arc<RuntimePool>,
}

/// The URL a request arrived with, kept when a rewrite changes its URI: the
/// application renders the rewritten route under the URL the browser shows.
#[derive(Debug, Clone)]
struct Rewritten {
    original: http::Uri,
}

/// The application as the end of the Rust middleware chain. It is shared
/// behind an `Arc` so a request's route-scoped middleware can end in it too.
struct Entry(Arc<Application>);

impl Terminal for Entry {
    fn respond(&self, request: Request) -> BoxFuture<'_, Response> {
        Box::pin(self.0.respond(request))
    }
}

/// What answers a resolved route, after the route's own Rust middleware.
struct Finish {
    application: Arc<Application>,
    plan: Option<Plan>,
}

impl Terminal for Finish {
    fn respond(&self, request: Request) -> BoxFuture<'_, Response> {
        Box::pin(self.application.finish(request, self.plan.clone()))
    }
}

/// The URL pattern the route file that answers `plan` is for: its
/// directories below the tree's root, without groups and slots.
/// `(shop)/@cart/items/[id:int]/page.tsx` answers `/items/[id:int]`.
pub(crate) fn route_pattern(plan: &Plan) -> Option<String> {
    let file = plan.leaf_file()?;
    let directories = file
        .rsplit_once('/')
        .map_or("", |(directories, _)| directories);
    let tree = plan.root.directory.as_str();
    let directories = if tree.is_empty() {
        directories
    } else if directories == tree {
        ""
    } else {
        directories
            .strip_prefix(tree)
            .and_then(|rest| rest.strip_prefix('/'))
            .unwrap_or(directories)
    };
    let segments: Vec<&str> = directories
        .split('/')
        .filter(|segment| {
            !segment.is_empty()
                && !segment.starts_with('@')
                && !(segment.starts_with('(') && segment.ends_with(')'))
        })
        .collect();
    Some(format!("/{}", segments.join("/")))
}

/// Whether a JavaScript `middleware.ts` applies to any level of the plan.
fn script_middleware(plan: &Plan) -> bool {
    let mut level: Vec<&PlanNode> = vec![&plan.root];
    while !level.is_empty() {
        let mut below = Vec::new();
        for node in level {
            if node
                .files
                .get(&FileKind::Middleware)
                .is_some_and(|file| !file.ends_with(".rs"))
            {
                return true;
            }
            for slot in node.children.iter().chain(node.slots.values()) {
                if let PlanSlot::Matched { node } = slot {
                    below.push(&**node);
                }
            }
        }
        level = below;
    }
    false
}

/// The `middleware.rs` files of the directories a plan passes through,
/// parents before children.
fn native_middleware_files(plan: &Plan) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let mut level: Vec<&PlanNode> = vec![&plan.root];
    while !level.is_empty() {
        let mut below = Vec::new();
        for node in level {
            if let Some(file) = node.files.get(&FileKind::Middleware)
                && file.ends_with(".rs")
                && !found.contains(file)
            {
                found.push(file.clone());
            }
            for slot in node.children.iter().chain(node.slots.values()) {
                if let PlanSlot::Matched { node } = slot {
                    below.push(&**node);
                }
            }
        }
        level = below;
    }
    found
}

impl Application {
    /// Whether a prerendered page may answer: nothing that runs per request
    /// in JavaScript applies, and no rewrite changed what renders.
    fn serves_prerendered(&self, request: &Request, plan: &Plan) -> bool {
        if request.extensions().get::<Rewritten>().is_some() || script_middleware(plan) {
            return false;
        }
        self.middleware_matchers.is_empty()
            || self
                .middleware_matchers
                .matching_prerendered(&Facts::of(request))
                .is_empty()
    }

    /// Say in `spark-cache` how a prerendered page was served, unless the
    /// configuration turned that off.
    fn mark_cache(&self, response: &mut Response, status: &'static str) {
        if self.cache_header {
            response
                .headers_mut()
                .insert("spark-cache", http::HeaderValue::from_static(status));
        }
    }

    /// A navigation or action from a page of another build, refused before
    /// the page could mix that build's browser code with this one's. The
    /// browser loads the page anew when it sees this build named here.
    fn refuse_other_build(&self, request: &Request) -> Option<Response> {
        let own = self.build_id.as_deref()?;
        let theirs = request.headers().get(BUILD_HEADER)?;
        if theirs.as_bytes() == own.as_bytes() {
            return None;
        }
        let mut response = spark_http::text(
            StatusCode::CONFLICT,
            "The page is from an earlier build; load it again\n",
        );
        match http::HeaderValue::from_str(own) {
            Ok(value) => {
                response.headers_mut().insert(BUILD_HEADER, value);
            }
            Err(error) => tracing::error!(%error, "the build id is not a valid header value"),
        }
        Some(response)
    }

    /// Whether a server action comes from a page of this site, or of a host
    /// `actions.allowedOrigins` names. Browsers send `Origin` with every
    /// POST; without one, `Sec-Fetch-Site` decides.
    fn action_origin_allowed(&self, request: &Request) -> bool {
        let Some(origin) = request.headers().get(http::header::ORIGIN) else {
            return request
                .headers()
                .get("sec-fetch-site")
                .is_none_or(|site| site.as_bytes() != b"cross-site");
        };
        // An opaque origin (`null`) has no host to compare.
        let Some(origin) = origin
            .to_str()
            .ok()
            .and_then(|origin| origin.parse::<http::Uri>().ok())
            .and_then(|origin| origin.authority().cloned())
        else {
            return false;
        };
        let own = request_authority(request);
        own.eq_ignore_ascii_case(origin.as_str()) || self.actions.allows(origin.as_str())
    }

    /// Render a stale prerendered page again in the background, once.
    fn render_again(&self, prerendered: &Arc<Prerendered>, key: PageKey) {
        let Some(chain) = self.chain.get().and_then(std::sync::Weak::upgrade) else {
            return;
        };
        if !prerendered.claim(&key) {
            return;
        }
        let prerendered = Arc::clone(prerendered);
        tokio::spawn(async move {
            prerendered
                .regenerate(key, |request| {
                    let chain = Arc::clone(&chain);
                    async move { chain.run(request).await }
                })
                .await;
        });
    }

    async fn respond(self: &Arc<Self>, request: Request) -> Response {
        if request.uri().path() == IMAGE_PATH
            && let Some(images) = &self.images
        {
            return images.serve(&request).await;
        }
        if self.rules.is_empty() {
            return self.answer(request).await;
        }
        let mut facts = Facts::of(&request);
        let headers = self.rules.headers(&facts);
        let mut response = self.answer_with_rules(request, &mut facts).await;
        for (name, value) in headers {
            response.headers_mut().insert(name, value);
        }
        response
    }

    /// Static files, then native routes, then the application.
    async fn answer(self: &Arc<Self>, request: Request) -> Response {
        if let Some(response) = self.static_file(&request).await {
            return response;
        }
        match self.native(request).await {
            Routed::Answered(response) => response,
            Routed::Unmatched(request) => self.render(request).await,
        }
    }

    /// The error pages of the tree that answers the request.
    fn errors_for(&self, request: &Request) -> &TreeErrorPages {
        self.errors.of(self.tree_of(request).unwrap_or(""))
    }

    /// The directory of the root of the tree that answers the request: the
    /// one middleware assigned, otherwise its host's.
    fn tree_of(&self, request: &Request) -> Option<&str> {
        self.resolver
            .as_ref()?
            .root_directory(host_of(request).as_deref(), crate::hosts::assigned(request))
    }

    /// The route `path` leads to for `request`, in the tree middleware
    /// assigned or otherwise its host's.
    fn resolve(&self, request: &Request, path: &str) -> Option<Plan> {
        let resolver = self.resolver.as_ref()?;
        let tree = crate::hosts::assigned(request);
        if let Some(tree) = tree
            && !resolver.has_tree(tree)
        {
            tracing::error!(
                tree,
                "middleware assigned a route tree that does not exist; add it to `hosts` in spark.config.ts"
            );
        }
        resolver.resolve_in(path, host_of(request).as_deref(), tree)
    }

    /// The plan of an intercepting route answering a client navigation, over
    /// the page the browser shows (`spark-from`), if one does.
    fn intercepted(&self, request: &Request) -> Option<Plan> {
        if !navigating(request) {
            return None;
        }
        let from = request
            .headers()
            .get(FROM_HEADER)?
            .to_str()
            .ok()
            .filter(|from| from.starts_with('/'))?;
        self.resolver.as_ref()?.resolve_intercepted(
            from,
            request.uri().path(),
            host_of(request).as_deref(),
            crate::hosts::assigned(request),
        )
    }

    async fn answer_with_rules(self: &Arc<Self>, request: Request, facts: &mut Facts) -> Response {
        let errors = self.errors_for(&request);
        if let Some(redirect) = self.rules.redirect(facts) {
            let mut response = http::Response::new(Body::Empty);
            *response.status_mut() = redirect.status;
            match http::HeaderValue::from_str(&redirect.location) {
                Ok(location) => {
                    response
                        .headers_mut()
                        .insert(http::header::LOCATION, location);
                }
                Err(error) => {
                    tracing::error!(%error, location = redirect.location, "a configured redirect led to an invalid location");
                    return errors.response(StatusCode::INTERNAL_SERVER_ERROR);
                }
            }
            spark_http::label(&mut response, "redirect");
            return response;
        }

        let mut request = request;
        if let Some(target) = self.rules.rewrite(Phase::BeforeFiles, facts) {
            request = match rewrite(request, &target, facts) {
                Ok(request) => request,
                Err(RewriteFailed) => {
                    return errors.response(StatusCode::INTERNAL_SERVER_ERROR);
                }
            };
        }
        if let Some(response) = self.static_file(&request).await {
            return response;
        }
        if !self.answers_exactly(&request)
            && let Some(target) = self.rules.rewrite(Phase::AfterFiles, facts)
        {
            request = match rewrite(request, &target, facts) {
                Ok(request) => request,
                Err(RewriteFailed) => {
                    return errors.response(StatusCode::INTERNAL_SERVER_ERROR);
                }
            };
            if let Some(response) = self.static_file(&request).await {
                return response;
            }
        }
        let request = match self.native(request).await {
            Routed::Answered(response) => return response,
            Routed::Unmatched(request) => request,
        };
        let unrouted =
            self.resolver.is_some() && self.resolve(&request, request.uri().path()).is_none();
        if unrouted && let Some(target) = self.rules.rewrite(Phase::Fallback, facts) {
            let request = match rewrite(request, &target, facts) {
                Ok(request) => request,
                Err(RewriteFailed) => {
                    return errors.response(StatusCode::INTERNAL_SERVER_ERROR);
                }
            };
            return self.answer(request).await;
        }
        self.render(request).await
    }

    async fn static_file(&self, request: &Request) -> Option<Response> {
        match &self.assets {
            Some(assets) => assets.serve(request).await,
            None => None,
        }
    }

    async fn native(&self, request: Request) -> Routed {
        if self.routes.is_empty() {
            return Routed::Unmatched(request);
        }
        self.routes.route(request).await
    }

    /// Whether a route made only of fixed text answers the request, which
    /// rewrites after static files give way to.
    fn answers_exactly(&self, request: &Request) -> bool {
        let path = request.uri().path();
        self.routes.answers_exactly(request.method().as_str(), path)
            || self.resolve(request, path).is_some_and(|plan| plan.exact)
    }

    /// Resolve the route, then answer it through the Rust middleware of its
    /// directories.
    async fn render(self: &Arc<Self>, request: Request) -> Response {
        let plan = self
            .intercepted(&request)
            .or_else(|| self.resolve(&request, request.uri().path()));
        let scoped: Vec<Arc<dyn Middleware>> = plan
            .as_ref()
            .map(|plan| {
                native_middleware_files(plan)
                    .iter()
                    .filter_map(|file| Some((file, self.native.scoped(file)?)))
                    .map(|(file, middleware)| {
                        Arc::new(Bound {
                            middleware: middleware.clone(),
                            file: file.as_str().into(),
                            params: plan.params.clone(),
                            shared: self.shared.clone(),
                        }) as Arc<dyn Middleware>
                    })
                    .collect()
            })
            .unwrap_or_default();
        let pattern = plan.as_ref().and_then(route_pattern);
        let mut response = if scoped.is_empty() {
            self.finish(request, plan).await
        } else {
            let finish = Finish {
                application: Arc::clone(self),
                plan,
            };
            Next::start(scoped.into(), Arc::new(finish))
                .run(request)
                .await
        };
        if let Some(pattern) = pattern {
            tracing::Span::current().record("route", pattern.as_str());
            spark_http::label(&mut response, pattern);
        }
        response
    }

    /// Answer a resolved route: in Rust when its handler is a `route.rs`,
    /// otherwise in JavaScript.
    async fn finish(&self, request: Request, plan: Option<Plan>) -> Response {
        let path = request.uri().path().to_owned();
        let errors = self.errors_for(&request);
        if let Some(plan) = &plan
            && let Some(file) = plan.leaf_file().filter(|file| file.ends_with(".rs"))
        {
            let file = file.to_owned();
            let span = tracing::debug_span!("native", file = file.as_str());
            return self
                .native
                .call(&file, request, plan.params.clone(), self.shared.clone())
                .instrument(span)
                .await;
        }
        if let Some(response) = self.refuse_other_build(&request) {
            return response;
        }
        // JavaScript runs the action a POST to anything but a route handler carries.
        let action = request.method() == http::Method::POST
            && plan.as_ref().is_none_or(|plan| plan.leaf != Leaf::Route);
        if action && !self.action_origin_allowed(&request) {
            return spark_http::text(
                StatusCode::FORBIDDEN,
                "Cross-origin server actions are refused\n",
            );
        }
        let rendering_prerendered =
            self.prerendering || request.extensions().get::<RenderingPrerendered>().is_some();
        // Set when the page is prerendered but its stored copy is not used
        let mut missed = false;
        // A page with holes: its shell goes to JavaScript, which sends it at
        // once and resumes it. A rewrite renders another page, and a
        // navigation needs the whole payload, so neither uses it.
        let mut shell = None;
        // A page `cacheComponents` keeps whose parameters the build did not
        // list: stored once this request has rendered it.
        let mut unstored = None;
        if !rendering_prerendered
            && let Some(prerendered) = &self.prerendered
            && let Some(plan) = plan.as_ref().filter(|plan| !plan.intercepted)
            && let Some(key) = prerendered.key_for(
                &request,
                plan.host.is_some().then(|| host_of(&request)).flatten(),
            )
        {
            let unrewritten = request.extensions().get::<Rewritten>().is_none();
            let full_load = unrewritten && !navigating(&request);
            // A prefetch of a page with holes is answered with its shell.
            let prefetch = unrewritten
                && navigating(&request)
                && request
                    .headers()
                    .get("spark-prefetch")
                    .is_some_and(|value| value.as_bytes() == b"1");
            if let Some((stored, stale)) = prerendered.shell(&key) {
                if full_load || prefetch {
                    shell = Some((stored, if stale { "STALE" } else { "HIT" }));
                }
                if stale {
                    self.render_again(prerendered, key);
                }
            } else if prerendered.has(&key) {
                if self.serves_prerendered(&request, plan)
                    && let Some((mut response, stale)) = prerendered.serve(&request, &key).await
                {
                    self.mark_cache(&mut response, if stale { "STALE" } else { "HIT" });
                    if stale {
                        self.render_again(prerendered, key);
                    }
                    return response;
                }
                missed = true;
            } else if self.cache_components
                && plan.leaf == Leaf::Page
                && request.method() == http::Method::GET
                && full_load
            {
                // Until it has a page of its own, a value the build did not
                // list is answered with the shell its route's URLs share.
                if let Some(pattern) = route_pattern(plan)
                    && let Some((route_key, stored, stale)) = prerendered.route_shell(
                        plan.host.is_some().then(|| host_of(&request)).flatten(),
                        &pattern,
                    )
                {
                    shell = Some((stored, "MISS"));
                    if stale {
                        self.render_again(prerendered, route_key);
                    }
                }
                unstored = Some(key);
            }
        }
        let route = plan
            .as_ref()
            .and_then(route_pattern)
            .unwrap_or_else(|| "unmatched".to_owned());
        let mut bridged = describe(&request);
        let original = request.extensions().get::<Rewritten>();
        let mut context = serde_json::Map::new();
        if self.resolver.is_some() {
            context.insert("route".to_owned(), serde_json::json!(plan));
            // Without a route, the page that says so comes from the root of
            // the request's tree; JavaScript middleware that rewrites also
            // resolves within it.
            context.insert("tree".to_owned(), serde_json::json!(self.tree_of(&request)));
        }
        let dimensions = crate::dimensions::of(&request);
        if !dimensions.is_empty() {
            context.insert("dimensions".to_owned(), dimensions.to_json());
        }
        let attributes = crate::attributes::of(&request);
        if !attributes.is_empty() {
            context.insert("attributes".to_owned(), attributes.to_json());
        }
        if rendering_prerendered {
            context.insert("prerender".to_owned(), serde_json::json!(true));
        }
        if let Some((stored, _)) = &shell {
            context.insert("shell".to_owned(), (**stored).clone());
        }
        if original.is_some() {
            let target = request
                .uri()
                .path_and_query()
                .map_or("/", http::uri::PathAndQuery::as_str);
            context.insert("rewrite".to_owned(), serde_json::json!(target));
        }
        if !self.middleware_matchers.is_empty() {
            // Middleware matches the URL the browser asked for, as it sees it.
            let mut facts = Facts::of(&request);
            if let Some(original) = original {
                facts.path = original.original.path().to_owned();
                facts.query = original.original.query().map(str::to_owned);
            }
            // A prerendered page is rendered without the middleware that
            // leaves prerendered pages alone.
            let matching = if rendering_prerendered {
                self.middleware_matchers.matching_prerendered(&facts)
            } else {
                self.middleware_matchers.matching(&facts)
            };
            context.insert("middleware".to_owned(), serde_json::json!(matching));
        }
        if !context.is_empty() {
            match serde_json::to_string(&context) {
                Ok(context) => bridged.context = Some(context),
                Err(error) => {
                    tracing::error!(%error, path, "the resolved route could not be serialized");
                    return errors.response(StatusCode::INTERNAL_SERVER_ERROR);
                }
            }
        }
        let carries_body = carries_body(&request);
        let body = if action && carries_body {
            let declared = declared_length(&request);
            match read_action_body(declared, request.into_body(), self.actions.max_body_bytes).await
            {
                Ok(body) => Some(body),
                Err(ActionBodyRefused::TooLarge) => {
                    return spark_http::text(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        format!(
                            "The server action's request body is larger than the {} bytes actions.maxBodyBytes allows\n",
                            self.actions.max_body_bytes
                        ),
                    );
                }
                Err(ActionBodyRefused::Failed(reason)) => {
                    tracing::warn!(
                        path,
                        "reading a server action's request body failed: {reason}"
                    );
                    return spark_http::text(StatusCode::BAD_REQUEST, "Bad Request\n");
                }
            }
        } else {
            carries_body.then(|| forward_request_body(request.into_body()))
        };

        let started = std::time::Instant::now();
        let rendering = async {
            let pending = match self.pool.dispatch(bridged, body).await {
                Ok(pending) => pending,
                Err(error) => {
                    tracing::error!(%error, path, "no isolate could take the request");
                    return errors.response(StatusCode::SERVICE_UNAVAILABLE);
                }
            };
            respond(pending, &path, errors).await
        };
        let mut response = rendering
            .instrument(tracing::debug_span!("render", route = route.as_str()))
            .await;
        metrics::rendered(&route, started.elapsed());
        if missed {
            self.mark_cache(&mut response, "MISS");
        }
        if let Some((_, status)) = shell {
            self.mark_cache(&mut response, status);
        }
        // A page that failed or was not found is not kept.
        if let Some(key) = unstored
            && response.status() == StatusCode::OK
            && let Some(prerendered) = &self.prerendered
        {
            self.render_again(prerendered, key);
        }
        response
    }
}

/// Whether the client router asks for a payload rather than a page.
fn navigating(request: &Request) -> bool {
    request
        .headers()
        .get(http::header::ACCEPT)
        .and_then(|accept| accept.to_str().ok())
        .is_some_and(|accept| accept.contains(COMPONENT_TYPE))
}

/// A rewrite led to a target that is not a valid URL; it has been logged.
struct RewriteFailed;

/// Point `request` at `target`, a path with an optional query, remembering
/// the URL it arrived with.
fn rewrite(
    mut request: Request,
    target: &str,
    facts: &mut Facts,
) -> Result<Request, RewriteFailed> {
    point_at(&mut request, target).map_err(|reason| {
        tracing::error!(target, "a configured rewrite led nowhere: {reason}");
        RewriteFailed
    })?;
    facts.path = request.uri().path().to_owned();
    facts.query = request.uri().query().map(str::to_owned);
    Ok(request)
}

/// Point `request` at `target`, a path with an optional query, remembering
/// the URL it arrived with: the page renders for `target`, while what the
/// browser sees stays the original.
pub(crate) fn point_at(request: &mut Request, target: &str) -> Result<(), String> {
    let mut parts = request.uri().clone().into_parts();
    parts.path_and_query =
        Some(http::uri::PathAndQuery::try_from(target).map_err(|error| error.to_string())?);
    let uri = http::Uri::from_parts(parts).map_err(|error| error.to_string())?;
    if request.extensions().get::<Rewritten>().is_none() {
        let original = request.uri().clone();
        request.extensions_mut().insert(Rewritten { original });
    }
    *request.uri_mut() = uri;
    Ok(())
}

/// The host the request addressed, as the application sees it in its URL.
fn request_authority(request: &Request) -> String {
    spark_http::authority(request)
        .map(str::to_owned)
        .or_else(|| {
            request
                .extensions()
                .get::<Connection>()
                .and_then(|connection| connection.server)
                .map(|address| address.to_string())
        })
        .unwrap_or_else(|| "localhost".to_owned())
}

fn describe(request: &Request) -> BridgeRequest {
    let connection = request.extensions().get::<Connection>();
    let scheme = if connection.is_some_and(|connection| connection.secure) {
        "https"
    } else {
        "http"
    };
    let authority = request_authority(request);
    let uri = request
        .extensions()
        .get::<Rewritten>()
        .map_or(request.uri(), |rewritten| &rewritten.original);
    let path_and_query = uri
        .path_and_query()
        .map_or("/", http::uri::PathAndQuery::as_str);
    BridgeRequest {
        method: request.method().as_str().to_owned(),
        url: format!("{scheme}://{authority}{path_and_query}"),
        headers: request
            .headers()
            .iter()
            .filter_map(|(name, value)| {
                value
                    .to_str()
                    .ok()
                    .map(|value| (name.as_str().to_owned(), value.to_owned()))
            })
            .collect(),
        context: None,
    }
}

fn declared_length(request: &Request) -> Option<u64> {
    request
        .headers()
        .get(http::header::CONTENT_LENGTH)
        .and_then(|length| length.to_str().ok())
        .and_then(|length| length.trim().parse::<u64>().ok())
}

/// GET and HEAD requests have no body by definition; for everything else the
/// framing headers say whether one follows.
fn carries_body(request: &Request) -> bool {
    if request.method() == http::Method::GET || request.method() == http::Method::HEAD {
        return false;
    }
    match declared_length(request) {
        Some(length) => length > 0,
        None => {
            request
                .headers()
                .contains_key(http::header::TRANSFER_ENCODING)
                || request.version() >= http::Version::HTTP_2
        }
    }
}

enum ActionBodyRefused {
    TooLarge,
    Failed(String),
}

/// Read a server action's body whole, refusing it once it is larger than
/// `limit`: the action decodes it all at once, so it is held in memory
/// either way, and an isolate is not taken up by a body it would refuse.
async fn read_action_body(
    declared: Option<u64>,
    mut body: RequestBody,
    limit: u64,
) -> Result<mpsc::Receiver<Result<Bytes, String>>, ActionBodyRefused> {
    if declared.is_some_and(|length| length > limit) {
        return Err(ActionBodyRefused::TooLarge);
    }
    let mut read = bytes::BytesMut::new();
    while let Some(chunk) = body.next_chunk().await {
        let chunk = chunk.map_err(|error| ActionBodyRefused::Failed(error.to_string()))?;
        let length = u64::try_from(read.len() + chunk.len()).unwrap_or(u64::MAX);
        if length > limit {
            return Err(ActionBodyRefused::TooLarge);
        }
        read.extend_from_slice(&chunk);
    }
    let (sender, receiver) = mpsc::channel(1);
    if sender.try_send(Ok(read.freeze())).is_err() {
        tracing::error!("a server action's body could not be queued for the handler");
    }
    Ok(receiver)
}

fn forward_request_body(mut body: RequestBody) -> mpsc::Receiver<Result<Bytes, String>> {
    let (sender, receiver) = mpsc::channel(REQUEST_CHANNEL_DEPTH);
    tokio::spawn(async move {
        while let Some(chunk) = body.next_chunk().await {
            let chunk = chunk.map_err(|error| error.to_string());
            if sender.send(chunk).await.is_err() {
                break;
            }
        }
    });
    receiver
}

async fn respond(pending: PendingResponse, path: &str, errors: &TreeErrorPages) -> Response {
    let PendingResponse { head, body } = pending;
    let head = match head.await {
        Ok(Ok(head)) => head,
        Ok(Err(HandlerError { message })) => {
            tracing::error!(path, "the request handler failed:\n{message}");
            return errors.response(StatusCode::INTERNAL_SERVER_ERROR);
        }
        Err(_) => {
            tracing::error!(path, "the isolate stopped before answering");
            return errors.response(StatusCode::INTERNAL_SERVER_ERROR);
        }
    };

    let status = StatusCode::from_u16(head.status).unwrap_or_else(|_| {
        tracing::error!(
            path,
            status = head.status,
            "the handler answered with an invalid status"
        );
        StatusCode::INTERNAL_SERVER_ERROR
    });
    let (sender, stream) = streaming::channel(RESPONSE_CHANNEL_DEPTH);
    let mut response = http::Response::new(Body::Stream(stream));
    *response.status_mut() = status;
    for (name, value) in &head.headers {
        match (
            http::HeaderName::from_bytes(name.as_bytes()),
            http::HeaderValue::from_str(value),
        ) {
            (Ok(name), Ok(value)) => {
                response.headers_mut().append(name, value);
            }
            _ => tracing::warn!(path, name, "dropping a response header the handler set"),
        }
    }
    tokio::spawn(forward_response_body(body, sender, path.to_owned()));
    response
}

async fn forward_response_body(
    mut body: mpsc::Receiver<Result<Bytes, HandlerError>>,
    sender: streaming::StreamSender,
    path: String,
) {
    while let Some(chunk) = body.recv().await {
        match chunk {
            Ok(chunk) => {
                if sender.send(chunk).await.is_err() {
                    // The client went away; dropping `body` tells the
                    // handler's stream to stop.
                    return;
                }
            }
            Err(HandlerError { message }) => {
                tracing::error!(path, "the response body failed mid-stream:\n{message}");
                sender.abort("the response body failed").await;
                return;
            }
        }
    }
}
