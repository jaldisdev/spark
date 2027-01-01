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

//! Native route handlers: `route.rs` files in the routes directory.
//!
//! ```ignore
//! use spark::route::{Json, Request, Result, RouteContext};
//!
//! #[derive(serde::Deserialize)]
//! pub struct Params {
//!     id: i64,
//! }
//!
//! pub async fn get(_request: Request, context: RouteContext<Params>) -> Result<Json<i64>> {
//!     Ok(Json(context.params.id * 2))
//! }
//! ```
//!
//! A file's handlers are lowercase `pub async fn`s named after the methods
//! they answer. Each takes the request, and optionally a [`RouteContext`]
//! whose parameters arrive in whatever type the handler names.

use std::any::{Any, TypeId};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http::HeaderValue;
pub use http::{Method, StatusCode, header};
use percent_encoding::utf8_percent_encode;
use serde::Serialize;
use serde::de::DeserializeOwned;
use spark_kv::{Kv, KvError};
use spark_router::resolve::{ParamValue, Resolver};

use crate::attributes::Attributes;
use crate::blocking::Watched;
use crate::cache::{Invalidations, revalidated_path_tag};
use crate::cookie::COMPONENT;
pub use crate::cookie::{Cookie, SameSite, cookie, cookies, set_cookie};
use crate::dimensions::Dimensions;
pub use crate::http::{Body, Request, Response};
pub use crate::middleware::Next;
use crate::middleware::{BoxFuture, Middleware};
use spark_runtime::command::Plugin;

/// What a handler may return.
pub trait IntoResponse {
    fn into_response(self) -> Response;
}

impl IntoResponse for Response {
    fn into_response(self) -> Response {
        self
    }
}

impl IntoResponse for StatusCode {
    fn into_response(self) -> Response {
        let mut response = http::Response::new(Body::Empty);
        *response.status_mut() = self;
        response
    }
}

impl IntoResponse for () {
    fn into_response(self) -> Response {
        StatusCode::NO_CONTENT.into_response()
    }
}

fn text(body: Bytes) -> Response {
    let mut response = http::Response::new(Body::Bytes(body));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
}

impl IntoResponse for String {
    fn into_response(self) -> Response {
        text(Bytes::from(self))
    }
}

impl IntoResponse for &'static str {
    fn into_response(self) -> Response {
        text(Bytes::from_static(self.as_bytes()))
    }
}

impl IntoResponse for Bytes {
    fn into_response(self) -> Response {
        let mut response = http::Response::new(Body::Bytes(self));
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        );
        response
    }
}

impl<T: IntoResponse> IntoResponse for (StatusCode, T) {
    fn into_response(self) -> Response {
        let mut response = self.1.into_response();
        *response.status_mut() = self.0;
        response
    }
}

impl<T: IntoResponse, E: IntoResponse> IntoResponse for std::result::Result<T, E> {
    fn into_response(self) -> Response {
        match self {
            Ok(value) => value.into_response(),
            Err(error) => error.into_response(),
        }
    }
}

/// A value sent as JSON.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Json<T>(pub T);

impl<T: Serialize> IntoResponse for Json<T> {
    fn into_response(self) -> Response {
        match serde_json::to_vec(&self.0) {
            Ok(encoded) => {
                let mut response = http::Response::new(Body::Bytes(Bytes::from(encoded)));
                response.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/json"),
                );
                response
            }
            Err(error) => Error::from(error).into_response(),
        }
    }
}

/// A redirect to another URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Redirect {
    status: StatusCode,
    location: String,
}

impl Redirect {
    /// A temporary redirect (307), which keeps the method.
    pub fn to(location: impl Into<String>) -> Self {
        Self {
            status: StatusCode::TEMPORARY_REDIRECT,
            location: location.into(),
        }
    }

    /// A permanent redirect (308), which keeps the method.
    pub fn permanent(location: impl Into<String>) -> Self {
        Self {
            status: StatusCode::PERMANENT_REDIRECT,
            location: location.into(),
        }
    }

    /// See other (303): continue with a GET, as after handling a form.
    pub fn see_other(location: impl Into<String>) -> Self {
        Self {
            status: StatusCode::SEE_OTHER,
            location: location.into(),
        }
    }
}

impl IntoResponse for Redirect {
    fn into_response(self) -> Response {
        match HeaderValue::from_str(&self.location) {
            Ok(location) => {
                let mut response = self.status.into_response();
                response.headers_mut().insert(header::LOCATION, location);
                response
            }
            Err(_) => Error::internal(format!(
                "the redirect location {:?} is not a valid header value",
                self.location
            ))
            .into_response(),
        }
    }
}

/// A failure a handler reports with `?`.
///
/// Any error converts into one; it becomes a 500 whose details are logged
/// but not sent. [`Error::new`] chooses the status and a message the client
/// may see.
#[derive(Debug)]
pub struct Error {
    status: StatusCode,
    /// Sent to the client.
    public: Option<String>,
    /// Logged, never sent.
    private: Option<String>,
}

impl Error {
    /// An error with a status and a message the client sees.
    pub fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            public: Some(message.into()),
            private: None,
        }
    }

    /// A 500 with a cause that is logged and not sent.
    pub fn internal(cause: impl Into<String>) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            public: None,
            private: Some(cause.into()),
        }
    }

    pub fn not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "Not Found")
    }

    pub fn status(&self) -> StatusCode {
        self.status
    }
}

impl<E: std::error::Error> From<E> for Error {
    fn from(error: E) -> Self {
        let mut cause = error.to_string();
        let mut source = error.source();
        while let Some(inner) = source {
            cause.push_str(&format!(": {inner}"));
            source = inner.source();
        }
        Self::internal(cause)
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        if let Some(cause) = &self.private {
            tracing::error!(
                status = self.status.as_u16(),
                cause,
                "a native route handler failed"
            );
        }
        let message = self
            .public
            .unwrap_or_else(|| self.status.canonical_reason().unwrap_or("Error").to_owned());
        (self.status, format!("{message}\n")).into_response()
    }
}

/// What handlers return when they use `?`.
pub type Result<T = Response, E = Error> = std::result::Result<T, E>;

/// A route's parameters when the handler names no type for them.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Params(serde_json::Map<String, serde_json::Value>);

impl Params {
    /// A parameter converted to `T`: `[id:int]` reads as a number, a
    /// catch-all as a list.
    pub fn get<T: DeserializeOwned>(&self, name: &str) -> Result<T> {
        let value = self
            .0
            .get(name)
            .ok_or_else(|| Error::internal(format!("the route has no parameter {name:?}")))?;
        serde_json::from_value(value.clone()).map_err(|error| {
            Error::new(
                StatusCode::BAD_REQUEST,
                format!("parameter {name:?} is not usable here: {error}"),
            )
        })
    }
}

impl<'de> serde::Deserialize<'de> for Params {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        serde_json::Map::deserialize(deserializer).map(Self)
    }
}

type StateMap = HashMap<TypeId, Arc<dyn Any + Send + Sync>>;

/// What every handler can reach besides its request.
#[derive(Clone)]
pub(crate) struct Shared {
    pub(crate) state: Arc<StateMap>,
    pub(crate) kv: Kv,
    pub(crate) invalidations: Arc<Invalidations>,
    /// The route tree, for [`url_for`]; `None` when the application has none.
    pub(crate) routes: Option<Arc<Resolver>>,
    /// The path the application is served under; empty at the root.
    pub(crate) base_path: Arc<str>,
    /// How long one poll of native code may take before it is reported as
    /// blocking; `None` reports nothing.
    pub(crate) blocking: Option<Duration>,
}

impl Shared {
    /// `future`, reported as `label` when a poll of it blocks.
    fn watched<'a>(
        &self,
        label: &Arc<str>,
        future: BoxFuture<'a, Response>,
    ) -> BoxFuture<'a, Response> {
        match self.blocking {
            Some(threshold) => Box::pin(Watched::new(future, Arc::clone(label), threshold)),
            None => future,
        }
    }
}

fn shared(request: &Request) -> Result<&Shared> {
    request
        .extensions()
        .get::<Shared>()
        .ok_or_else(|| Error::internal("the request did not come through Spark's pipeline"))
}

/// Application state registered with `SparkBuilder::state`, for middleware,
/// which is given no `RouteContext`.
pub fn state<T: Send + Sync + 'static>(request: &Request) -> Result<Arc<T>> {
    shared(request)?
        .state
        .get(&TypeId::of::<T>())
        .and_then(|value| Arc::clone(value).downcast::<T>().ok())
        .ok_or_else(|| {
            Error::internal(format!(
                "no state of type {} was registered",
                std::any::type_name::<T>()
            ))
        })
}

/// Answer `request` as if it had asked for `target` (a path with an optional
/// query), while the browser keeps the URL it asked for, as a configured
/// rewrite does. For middleware that decides by more than the URL.
pub fn rewrite(request: &mut Request, target: &str) -> Result<()> {
    crate::dispatch::point_at(request, target).map_err(|reason| {
        Error::internal(format!("{target:?} is not a path to rewrite to: {reason}"))
    })
}

/// The application's key-value store, for middleware.
pub fn kv(request: &Request) -> Result<Kv> {
    Ok(shared(request)?.kv.clone())
}

/// Where the request's routes are looked up: its host, and the tree
/// middleware assigned it.
#[derive(Clone)]
struct RouteScope {
    host: Option<String>,
    tree: Option<String>,
}

impl RouteScope {
    fn of(request: &Request) -> Self {
        Self {
            host: crate::rules::host_of(request),
            tree: crate::hosts::assigned(request).map(str::to_owned),
        }
    }
}

/// The URL of the route `pattern` names, such as `/blog/[id:int]`, with
/// `params` in its parameters, for middleware; see [`RouteContext::url_for`].
pub fn url_for(request: &Request, pattern: &str, params: impl Serialize) -> Result<String> {
    url_in(shared(request)?, &RouteScope::of(request), pattern, params)
}

/// The URL `pattern` gives with `params`, checked against the route tree.
fn url_in(
    shared: &Shared,
    scope: &RouteScope,
    pattern: &str,
    params: impl Serialize,
) -> Result<String> {
    let refuse = |reason: String| Error::internal(format!("url_for({pattern:?}): {reason}"));
    let values = match serde_json::to_value(params).map_err(|error| refuse(error.to_string()))? {
        serde_json::Value::Object(values) => values,
        serde_json::Value::Null => serde_json::Map::new(),
        _ => {
            return Err(refuse(
                "the parameters must be a struct or a map".to_owned(),
            ));
        }
    };
    let path = fill(pattern, &values).map_err(refuse)?;
    let routes = shared
        .routes
        .as_ref()
        .ok_or_else(|| refuse("the application has no route tree".to_owned()))?;
    let plan = routes
        .resolve_in(&path, scope.host.as_deref(), scope.tree.as_deref())
        .ok_or_else(|| refuse(format!("no route answers {path}")))?;
    let answering = crate::dispatch::route_pattern(&plan)
        .ok_or_else(|| refuse(format!("nothing answers {path} on its own")))?;
    if answering != pattern {
        return Err(refuse(format!(
            "{path} is answered by {answering}, not by this pattern"
        )));
    }
    Ok(format!("{}{path}", shared.base_path))
}

/// The path `pattern` gives with `values`, encoded as `href()` in JavaScript
/// encodes it. Every value must be used.
fn fill(
    pattern: &str,
    values: &serde_json::Map<String, serde_json::Value>,
) -> std::result::Result<String, String> {
    let text = |name: &str| -> std::result::Result<String, String> {
        match values.get(name) {
            Some(serde_json::Value::String(text)) => Ok(text.clone()),
            Some(serde_json::Value::Number(number)) => Ok(number.to_string()),
            Some(_) => Err(format!("{name:?} must be text or a number")),
            None => Err(format!("{name:?} is missing")),
        }
    };
    let mut used = Vec::new();
    let mut segments = Vec::new();
    for segment in pattern.split('/').filter(|segment| !segment.is_empty()) {
        let optional = segment.starts_with("[[...") && segment.ends_with("]]");
        if optional || (segment.starts_with("[...") && segment.ends_with(']')) {
            let inner = segment.trim_start_matches('[').trim_end_matches(']');
            let name = inner
                .trim_start_matches("...")
                .split([':', '='])
                .next()
                .unwrap_or_default();
            used.push(name.to_owned());
            let parts = match values.get(name) {
                None if optional => continue,
                Some(serde_json::Value::Array(parts)) if !parts.is_empty() => parts,
                _ => return Err(format!("{name:?} needs a list of at least one segment")),
            };
            for part in parts {
                let serde_json::Value::String(part) = part else {
                    return Err(format!("the segments of {name:?} must be text"));
                };
                segments.push(utf8_percent_encode(part, COMPONENT).to_string());
            }
            continue;
        }
        let mut filled = String::new();
        let mut rest = segment;
        while let Some(start) = rest.find('[') {
            let end = rest[start..]
                .find(']')
                .map(|end| start + end)
                .ok_or_else(|| format!("{segment:?} has an unclosed parameter"))?;
            filled.push_str(&rest[..start]);
            let name = rest[start + 1..end]
                .split([':', '='])
                .next()
                .unwrap_or_default();
            used.push(name.to_owned());
            filled.push_str(&utf8_percent_encode(&text(name)?, COMPONENT).to_string());
            rest = &rest[end + 1..];
        }
        filled.push_str(rest);
        segments.push(filled);
    }
    if let Some(unknown) = values.keys().find(|name| !used.contains(name)) {
        return Err(format!("the pattern has no parameter {unknown:?}"));
    }
    Ok(format!("/{}", segments.join("/")))
}

/// The surroundings of one request to a native route.
pub struct RouteContext<P = Params> {
    /// The route's parameters, converted by the route's converters and then
    /// deserialized into `P`.
    pub params: P,
    dimensions: Dimensions,
    attributes: Attributes,
    scope: RouteScope,
    shared: Shared,
}

impl<P> RouteContext<P> {
    /// The URL of the route `pattern` names, such as `/blog/[id:int]`, with
    /// `params` in its parameters: a struct or a map, a catch-all's value a
    /// list. It fails unless the URL is answered by that route, in this
    /// request's tree, and starts with the application's base path.
    ///
    /// ```ignore
    /// let location = context.url_for("/users/[id:int]", serde_json::json!({ "id": 42 }))?;
    /// ```
    pub fn url_for(&self, pattern: &str, params: impl Serialize) -> Result<String> {
        url_in(&self.shared, &self.scope, pattern, params)
    }

    /// A dimension middleware set for this request, such as the locale.
    pub fn dimension(&self, name: &str) -> Option<&str> {
        self.dimensions.get(name)
    }

    /// An attribute middleware set for this request, such as the session.
    pub fn attribute(&self, name: &str) -> Option<&serde_json::Value> {
        self.attributes.get(name)
    }

    /// Application state registered with `SparkBuilder::state`.
    pub fn state<T: Send + Sync + 'static>(&self) -> Result<Arc<T>> {
        self.shared
            .state
            .get(&TypeId::of::<T>())
            .and_then(|value| Arc::clone(value).downcast::<T>().ok())
            .ok_or_else(|| {
                Error::internal(format!(
                    "no state of type {} was registered",
                    std::any::type_name::<T>()
                ))
            })
    }

    /// The application's key-value store.
    pub fn kv(&self) -> &Kv {
        &self.shared.kv
    }

    /// Mark data cached with `tag` as stale, everywhere the store reaches.
    pub async fn revalidate_tag(&self, tag: &str) -> std::result::Result<(), KvError> {
        self.shared
            .invalidations
            .invalidate(&[tag.to_owned()])
            .await
    }

    /// Mark data fetched while rendering `path` as stale; with `layout`,
    /// everything at and below it.
    pub async fn revalidate_path(
        &self,
        path: &str,
        layout: bool,
    ) -> std::result::Result<(), KvError> {
        self.shared
            .invalidations
            .invalidate(&[revalidated_path_tag(path, layout)])
            .await
    }
}

/// The route's converted parameters, deserialized into what the handler asks for.
fn params_as<P: DeserializeOwned>(params: Vec<(String, ParamValue)>) -> Result<P> {
    let object: serde_json::Map<String, serde_json::Value> = params
        .into_iter()
        .map(|(name, value)| {
            let value = match value {
                ParamValue::Text(text) => serde_json::Value::String(text),
                ParamValue::Integer(number) => serde_json::Value::from(number),
                ParamValue::List(parts) => serde_json::Value::from(parts),
            };
            (name, value)
        })
        .collect();
    serde_json::from_value::<P>(serde_json::Value::Object(object)).map_err(|error| {
        Error::new(
            StatusCode::BAD_REQUEST,
            format!("the route's parameters are not usable here: {error}"),
        )
    })
}

type Call = dyn Fn(Request, Vec<(String, ParamValue)>, Shared) -> BoxFuture<'static, Response>
    + Send
    + Sync;

/// One handler, adapted to how the server calls it.
#[derive(Clone)]
pub struct Handler(Arc<Call>);

/// Adapt `pub async fn get(request: Request) -> impl IntoResponse`.
pub fn without_context<F, Fut, R>(handler: F) -> Handler
where
    F: Fn(Request) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = R> + Send + 'static,
    R: IntoResponse,
{
    Handler(Arc::new(move |request, _params, _shared| {
        let pending = handler(request);
        Box::pin(async move { pending.await.into_response() })
    }))
}

/// Adapt `pub async fn get(request: Request, context: RouteContext<P>)`.
pub fn with_context<F, Fut, P, R>(handler: F) -> Handler
where
    F: Fn(Request, RouteContext<P>) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = R> + Send + 'static,
    P: DeserializeOwned + Send + 'static,
    R: IntoResponse,
{
    let handler = Arc::new(handler);
    Handler(Arc::new(move |request, params, shared| {
        let handler = Arc::clone(&handler);
        Box::pin(async move {
            let params = match params_as::<P>(params) {
                Ok(params) => params,
                Err(error) => return error.into_response(),
            };
            let dimensions = crate::dimensions::of(&request);
            let attributes = crate::attributes::of(&request);
            let scope = RouteScope::of(&request);
            handler(
                request,
                RouteContext {
                    params,
                    dimensions,
                    attributes,
                    scope,
                    shared,
                },
            )
            .await
            .into_response()
        })
    }))
}

/// The handlers of one `route.rs` file, by method.
#[derive(Clone, Default)]
pub struct RouteFile {
    handlers: BTreeMap<String, Handler>,
}

impl RouteFile {
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn handler(mut self, method: Method, handler: Handler) -> Self {
        self.handlers.insert(method.as_str().to_owned(), handler);
        self
    }

    /// The methods this file answers, as an `Allow` header lists them.
    fn allowed(&self) -> String {
        let mut methods: Vec<&str> = self.handlers.keys().map(String::as_str).collect();
        if self.handlers.contains_key("GET") && !self.handlers.contains_key("HEAD") {
            methods.push("HEAD");
        }
        if !self.handlers.contains_key("OPTIONS") {
            methods.push("OPTIONS");
        }
        methods.sort_unstable();
        methods.join(", ")
    }
}

type MiddlewareCall = dyn Fn(Request, Vec<(String, ParamValue)>, Shared, Next) -> BoxFuture<'static, Response>
    + Send
    + Sync;

/// A `middleware.rs` function, adapted to how the server calls it.
#[derive(Clone)]
pub struct NativeMiddleware(Arc<MiddlewareCall>);

/// Adapt `pub async fn middleware(request: Request, next: Next)`.
pub fn middleware_without_context<F, Fut, R>(middleware: F) -> NativeMiddleware
where
    F: Fn(Request, Next) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = R> + Send + 'static,
    R: IntoResponse,
{
    NativeMiddleware(Arc::new(move |request, _params, _shared, next| {
        let pending = middleware(request, next);
        Box::pin(async move { pending.await.into_response() })
    }))
}

/// Adapt `pub async fn middleware(request: Request, context: RouteContext<P>, next: Next)`.
pub fn middleware_with_context<F, Fut, P, R>(middleware: F) -> NativeMiddleware
where
    F: Fn(Request, RouteContext<P>, Next) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = R> + Send + 'static,
    P: DeserializeOwned + Send + 'static,
    R: IntoResponse,
{
    let middleware = Arc::new(middleware);
    NativeMiddleware(Arc::new(move |request, params, shared, next| {
        let middleware = Arc::clone(&middleware);
        Box::pin(async move {
            let params = match params_as::<P>(params) {
                Ok(params) => params,
                Err(error) => return error.into_response(),
            };
            let dimensions = crate::dimensions::of(&request);
            let attributes = crate::attributes::of(&request);
            let scope = RouteScope::of(&request);
            middleware(
                request,
                RouteContext {
                    params,
                    dimensions,
                    attributes,
                    scope,
                    shared,
                },
                next,
            )
            .await
            .into_response()
        })
    }))
}

/// A middleware bound to one request's parameters, as the chain runs it.
pub(crate) struct Bound {
    pub(crate) middleware: NativeMiddleware,
    /// Its file, for reports.
    pub(crate) file: Arc<str>,
    pub(crate) params: Vec<(String, ParamValue)>,
    pub(crate) shared: Shared,
}

impl Middleware for Bound {
    fn handle(&self, request: Request, next: Next) -> BoxFuture<'_, Response> {
        self.shared.watched(
            &self.file,
            (self.middleware.0)(request, self.params.clone(), self.shared.clone(), next),
        )
    }
}

/// The global `src/middleware.rs` and the patterns it runs for.
#[derive(Clone)]
pub(crate) struct GlobalMiddleware {
    pub(crate) middleware: NativeMiddleware,
    pub(crate) matcher: Option<&'static [&'static str]>,
}

impl GlobalMiddleware {
    /// The middleware as the chain runs it: only for requests its matcher
    /// selects.
    pub(crate) fn bind(
        self,
        converters: &spark_router::Converters,
        shared: Shared,
    ) -> std::result::Result<impl Middleware, crate::rules::RuleError> {
        let matcher = self.matcher.map(|patterns| {
            patterns
                .iter()
                .map(|source| serde_json::json!({ "source": source }))
                .collect::<Vec<_>>()
        });
        let matchers = crate::rules::MiddlewareMatchers::new(
            Some(&serde_json::json!([{ "matcher": matcher }])),
            converters,
        )?;
        Ok(MatchedMiddleware {
            middleware: self.middleware,
            matchers,
            shared,
        })
    }
}

struct MatchedMiddleware {
    middleware: NativeMiddleware,
    matchers: crate::rules::MiddlewareMatchers,
    shared: Shared,
}

impl Middleware for MatchedMiddleware {
    fn handle(&self, request: Request, next: Next) -> BoxFuture<'_, Response> {
        let facts = crate::rules::Facts::of(&request);
        if self.matchers.matching(&facts).is_empty() {
            return Box::pin(next.run(request));
        }
        self.shared.watched(
            &GLOBAL_MIDDLEWARE_FILE.into(),
            (self.middleware.0)(request, Vec::new(), self.shared.clone(), next),
        )
    }
}

/// The global middleware's file, for reports.
const GLOBAL_MIDDLEWARE_FILE: &str = "src/middleware.rs";

/// An application's native code: its route handlers and middleware by their
/// file in the route tree, and its command modules.
#[derive(Clone, Default)]
pub struct Native {
    files: BTreeMap<String, RouteFile>,
    scoped: BTreeMap<String, NativeMiddleware>,
    global: Option<GlobalMiddleware>,
    plugins: Vec<Plugin>,
}

impl Native {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register the handlers of the route file at `path`, relative to the
    /// routes directory (`api/users/[id:int]/route.rs`).
    #[must_use]
    pub fn file(mut self, path: impl Into<String>, file: RouteFile) -> Self {
        self.files.insert(path.into(), file);
        self
    }

    /// Register `src/middleware.rs`, which wraps every request it matches.
    /// `matcher` lists route patterns; without one, it wraps all requests.
    #[must_use]
    pub fn global_middleware(
        mut self,
        middleware: NativeMiddleware,
        matcher: Option<&'static [&'static str]>,
    ) -> Self {
        self.global = Some(GlobalMiddleware {
            middleware,
            matcher,
        });
        self
    }

    /// Register the `middleware.rs` at `path` in the route tree, which wraps
    /// the routes at and below its directory.
    #[must_use]
    pub fn middleware(mut self, path: impl Into<String>, middleware: NativeMiddleware) -> Self {
        self.scoped.insert(path.into(), middleware);
        self
    }

    /// Register the commands of a `src/commands/*.rs` file.
    #[must_use]
    pub fn commands(mut self, plugin: Plugin) -> Self {
        self.plugins.push(plugin);
        self
    }

    /// The route tree's native files: handlers and route-scoped middleware.
    pub(crate) fn paths(&self) -> impl Iterator<Item = &str> {
        self.files
            .keys()
            .chain(self.scoped.keys())
            .map(String::as_str)
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.files.is_empty() && self.scoped.is_empty()
    }

    pub(crate) fn scoped(&self, path: &str) -> Option<&NativeMiddleware> {
        self.scoped.get(path)
    }

    pub(crate) fn take_global(&mut self) -> Option<GlobalMiddleware> {
        self.global.take()
    }

    pub(crate) fn plugins(&self) -> &[Plugin] {
        &self.plugins
    }

    pub(crate) fn take_plugins(&mut self) -> Vec<Plugin> {
        std::mem::take(&mut self.plugins)
    }

    /// Answer `request` with the handlers of `path`.
    pub(crate) async fn call(
        &self,
        path: &str,
        request: Request,
        params: Vec<(String, ParamValue)>,
        shared: Shared,
    ) -> Response {
        let Some(file) = self.files.get(path) else {
            tracing::error!(
                path,
                "the route tree names a native route that was not compiled in"
            );
            return Error::internal("missing native route").into_response();
        };
        let method = request.method().as_str().to_owned();
        let handler = file.handlers.get(&method).or_else(|| {
            (method == "HEAD")
                .then(|| file.handlers.get("GET"))
                .flatten()
        });
        let Some(handler) = handler.cloned() else {
            let mut response = if method == "OPTIONS" {
                StatusCode::NO_CONTENT.into_response()
            } else {
                (StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed").into_response()
            };
            if let Ok(allow) = HeaderValue::from_str(&file.allowed()) {
                response.headers_mut().insert(header::ALLOW, allow);
            }
            return response;
        };
        let label: Arc<str> = format!("{path} {method}").into();
        let handling = shared.watched(&label, (handler.0)(request, params, shared.clone()));
        // Its own task, so a panic ends this request and not the server.
        match tokio::spawn(handling).await {
            Ok(response) => response,
            Err(error) => {
                let message = if error.is_panic() {
                    "the handler panicked"
                } else {
                    "the handler was cancelled"
                };
                tracing::error!(path, %error, "{message}");
                Error::internal(message).into_response()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::fill;

    fn filled(pattern: &str, values: serde_json::Value) -> std::result::Result<String, String> {
        match values {
            serde_json::Value::Object(values) => fill(pattern, &values),
            _ => Err("not an object".to_owned()),
        }
    }

    #[test]
    fn fills_parameters_as_href_does() {
        assert_eq!(filled("/", json!({})).as_deref(), Ok("/"));
        assert_eq!(
            filled("/files/[...path]", json!({ "path": ["a b", "c"] })).as_deref(),
            Ok("/files/a%20b/c")
        );
        assert_eq!(
            filled("/docs/[[...rest]]", json!({})).as_deref(),
            Ok("/docs")
        );
        assert_eq!(
            filled("/data/[file].json", json!({ "file": "x/y" })).as_deref(),
            Ok("/data/x%2Fy.json")
        );
        assert_eq!(
            filled("/blog/[id:int]", json!({ "id": 7 })).as_deref(),
            Ok("/blog/7")
        );
    }

    #[test]
    fn refuses_what_does_not_fit() {
        assert!(filled("/files/[...path]", json!({ "path": [] })).is_err());
        assert!(filled("/files/[...path]", json!({ "path": [1] })).is_err());
        assert!(filled("/blog/[id]", json!({ "id": true })).is_err());
        assert!(filled("/blog/[id", json!({ "id": 1 })).is_err());
        assert!(filled("/blog", json!({ "id": 1 })).is_err());
    }
}
