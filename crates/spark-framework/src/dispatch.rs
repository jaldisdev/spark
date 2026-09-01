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

use std::sync::Arc;

use bytes::Bytes;
use http::StatusCode;
use spark_runtime::{BridgeRequest, HandlerError, PendingResponse, RuntimePool};
use spark_transport::streaming;
use spark_transport::transport::{
    Dispatch, HttpRequest, HttpResponse, RequestBody, RequestParts, ResponseBody,
};
use tokio::sync::mpsc;

use crate::assets::StaticAssets;

/// How many request body chunks may wait for the handler to pull them.
const REQUEST_CHANNEL_DEPTH: usize = 4;
/// How many response chunks may wait for the connection to write them.
const RESPONSE_CHANNEL_DEPTH: usize = 16;

/// Answers requests with a static file when one matches, and with the
/// application's server handler otherwise.
#[derive(Clone)]
pub struct AppDispatch {
    pool: Arc<RuntimePool>,
    assets: Option<StaticAssets>,
}

impl AppDispatch {
    pub(crate) fn new(pool: Arc<RuntimePool>, assets: Option<StaticAssets>) -> Self {
        Self { pool, assets }
    }
}

impl Dispatch for AppDispatch {
    async fn handle_http(&self, request: HttpRequest) -> HttpResponse {
        let HttpRequest { parts, body, .. } = request;
        if let Some(assets) = &self.assets
            && let Some(response) = assets.serve(&parts).await
        {
            return response;
        }
        let bridged = describe(&parts);
        let body = carries_body(&parts).then(|| forward_request_body(body));

        let pending = match self.pool.dispatch(bridged, body).await {
            Ok(pending) => pending,
            Err(error) => {
                tracing::error!(%error, path = parts.path(), "no isolate could take the request");
                return HttpResponse::text(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Service Unavailable\n",
                );
            }
        };
        respond(pending, parts.path()).await
    }
}

fn describe(parts: &RequestParts) -> BridgeRequest {
    let authority = parts
        .authority()
        .map(str::to_owned)
        .or_else(|| parts.server.map(|address| address.to_string()))
        .unwrap_or_else(|| "localhost".to_owned());
    let query = parts.query();
    let url = if query.is_empty() {
        format!("{}://{authority}{}", parts.scheme.as_str(), parts.path())
    } else {
        format!(
            "{}://{authority}{}?{query}",
            parts.scheme.as_str(),
            parts.path()
        )
    };
    BridgeRequest {
        method: parts.method.as_str().to_owned(),
        url,
        headers: parts
            .headers
            .items()
            .into_iter()
            .map(|(name, value)| (name.to_owned(), value.to_owned()))
            .collect(),
    }
}

/// GET and HEAD requests have no body by definition; for everything else the
/// framing headers say whether one follows.
fn carries_body(parts: &RequestParts) -> bool {
    if parts.method == http::Method::GET || parts.method == http::Method::HEAD {
        return false;
    }
    let declared_length = parts
        .headers
        .get("content-length")
        .and_then(|length| length.trim().parse::<u64>().ok());
    match declared_length {
        Some(length) => length > 0,
        None => {
            parts.headers.contains("transfer-encoding") || parts.version >= http::Version::HTTP_2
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

async fn respond(pending: PendingResponse, path: &str) -> HttpResponse {
    let PendingResponse { head, body } = pending;
    let head = match head.await {
        Ok(Ok(head)) => head,
        Ok(Err(HandlerError { message })) => {
            tracing::error!(path, "the request handler failed:\n{message}");
            return HttpResponse::text(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Internal Server Error\n",
            );
        }
        Err(_) => {
            tracing::error!(path, "the isolate stopped before answering");
            return HttpResponse::text(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Internal Server Error\n",
            );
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
    let mut response = HttpResponse::new(status, ResponseBody::Stream(stream));
    for (name, value) in &head.headers {
        if let Err(error) = response.headers.append(name, value) {
            tracing::warn!(%error, path, name, "dropping a response header the handler set");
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
