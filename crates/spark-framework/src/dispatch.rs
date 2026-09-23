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

//! The request pipeline: Rust middleware, then static files, then the
//! application's server handler.

use std::sync::Arc;

use bytes::Bytes;
use http::StatusCode;
use spark_runtime::{BridgeRequest, HandlerError, PendingResponse, RuntimePool};
use spark_transport::streaming;
use spark_transport::transport::{Dispatch, HttpRequest, HttpResponse};
use tokio::sync::mpsc;

use crate::assets::StaticAssets;
use crate::http::{self as spark_http, Body, Connection, Request, RequestBody, Response};
use crate::middleware::{BoxFuture, Middleware, Next, Terminal};
use crate::routes::{NativeRoutes, Routed};
use spark_router::resolve::Resolver;

/// How many request body chunks may wait for the handler to pull them.
const REQUEST_CHANNEL_DEPTH: usize = 4;
/// How many response chunks may wait for the connection to write them.
const RESPONSE_CHANNEL_DEPTH: usize = 16;

/// Everything a request passes through, shared by all connections.
#[derive(Clone)]
pub(crate) struct Pipeline {
    middleware: Arc<[Arc<dyn Middleware>]>,
    terminal: Arc<dyn Terminal>,
}

impl Pipeline {
    pub(crate) fn new(
        middleware: Vec<Arc<dyn Middleware>>,
        assets: Option<StaticAssets>,
        routes: NativeRoutes,
        resolver: Option<Resolver>,
        errors: ErrorPages,
        pool: Arc<RuntimePool>,
    ) -> Self {
        Self {
            middleware: middleware.into(),
            terminal: Arc::new(Application {
                errors,
                assets,
                routes,
                resolver,
                pool,
            }),
        }
    }
}

impl Dispatch for Pipeline {
    async fn handle_http(&self, request: HttpRequest) -> HttpResponse {
        let request = spark_http::from_transport(request);
        let next = Next::start(Arc::clone(&self.middleware), Arc::clone(&self.terminal));
        spark_http::into_transport(next.run(request).await)
    }
}

/// Pages for the failures the application cannot render itself, written at
/// build time.
#[derive(Clone, Default)]
pub(crate) struct ErrorPages {
    internal: Option<Bytes>,
    unavailable: Option<Bytes>,
}

impl ErrorPages {
    /// Load `500.html` and `503.html` from `directory`; either may be absent.
    pub(crate) fn load(directory: &std::path::Path) -> std::io::Result<Self> {
        let read = |name: &str| match std::fs::read(directory.join(name)) {
            Ok(content) => Ok(Some(Bytes::from(content))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        };
        Ok(Self {
            internal: read("500.html")?,
            unavailable: read("503.html")?,
        })
    }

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

struct Application {
    errors: ErrorPages,
    assets: Option<StaticAssets>,
    routes: NativeRoutes,
    /// The application's route tree, when its bundle lists route files.
    resolver: Option<Resolver>,
    pool: Arc<RuntimePool>,
}

impl Terminal for Application {
    fn respond(&self, request: Request) -> BoxFuture<'_, Response> {
        Box::pin(async move {
            if let Some(assets) = &self.assets
                && let Some(response) = assets.serve(&request).await
            {
                return response;
            }
            let request = if self.routes.is_empty() {
                request
            } else {
                match self.routes.route(request).await {
                    Routed::Answered(response) => return response,
                    Routed::Unmatched(request) => request,
                }
            };
            self.render(request).await
        })
    }
}

impl Application {
    async fn render(&self, request: Request) -> Response {
        let path = request.uri().path().to_owned();
        let mut bridged = describe(&request);
        if let Some(resolver) = &self.resolver {
            let route = resolver.resolve(&path);
            match serde_json::to_string(&serde_json::json!({ "route": route })) {
                Ok(context) => bridged.context = Some(context),
                Err(error) => {
                    tracing::error!(%error, path, "the resolved route could not be serialized");
                    return self.errors.response(StatusCode::INTERNAL_SERVER_ERROR);
                }
            }
        }
        let carries_body = carries_body(&request);
        let body = carries_body.then(|| forward_request_body(request.into_body()));

        let pending = match self.pool.dispatch(bridged, body).await {
            Ok(pending) => pending,
            Err(error) => {
                tracing::error!(%error, path, "no isolate could take the request");
                return self.errors.response(StatusCode::SERVICE_UNAVAILABLE);
            }
        };
        respond(pending, &path, &self.errors).await
    }
}

fn describe(request: &Request) -> BridgeRequest {
    let connection = request.extensions().get::<Connection>();
    let scheme = if connection.is_some_and(|connection| connection.secure) {
        "https"
    } else {
        "http"
    };
    let authority = spark_http::authority(request)
        .map(str::to_owned)
        .or_else(|| {
            connection
                .and_then(|connection| connection.server)
                .map(|address| address.to_string())
        })
        .unwrap_or_else(|| "localhost".to_owned());
    let path_and_query = request
        .uri()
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

/// GET and HEAD requests have no body by definition; for everything else the
/// framing headers say whether one follows.
fn carries_body(request: &Request) -> bool {
    if request.method() == http::Method::GET || request.method() == http::Method::HEAD {
        return false;
    }
    let declared_length = request
        .headers()
        .get(http::header::CONTENT_LENGTH)
        .and_then(|length| length.to_str().ok())
        .and_then(|length| length.trim().parse::<u64>().ok());
    match declared_length {
        Some(length) => length > 0,
        None => {
            request
                .headers()
                .contains_key(http::header::TRANSFER_ENCODING)
                || request.version() >= http::Version::HTTP_2
        }
    }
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

async fn respond(pending: PendingResponse, path: &str, errors: &ErrorPages) -> Response {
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
