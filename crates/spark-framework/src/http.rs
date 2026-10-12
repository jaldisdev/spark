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

//! The request and response types middleware and native routes work with:
//! the `http` crate's, with Spark's body types.

use std::net::SocketAddr;

use bytes::Bytes;
use http::StatusCode;
use spark_transport::transport::{HttpRequest, HttpResponse, Scheme};
pub use spark_transport::transport::{RequestBody, ResponseBody as Body};

pub type Request = http::Request<RequestBody>;
pub type Response = http::Response<Body>;

/// Where a request came from, attached to every request as an extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Connection {
    pub secure: bool,
    pub client: Option<SocketAddr>,
    pub server: Option<SocketAddr>,
}

/// A response with a plain-text body.
pub fn text(status: StatusCode, body: impl Into<Bytes>) -> Response {
    let mut response = http::Response::new(Body::Bytes(body.into()));
    *response.status_mut() = status;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
}

pub(crate) fn from_transport(request: HttpRequest) -> Request {
    let HttpRequest {
        parts,
        body,
        disconnect,
    } = request;
    let mut converted = http::Request::new(body);
    *converted.method_mut() = parts.method;
    *converted.uri_mut() = parts.uri;
    *converted.version_mut() = parts.version;
    *converted.headers_mut() = parts.headers.into_map();
    converted.extensions_mut().insert(Connection {
        secure: matches!(parts.scheme, Scheme::Https),
        client: parts.client,
        server: parts.server,
    });
    converted.extensions_mut().insert(disconnect);
    converted
}

/// What answered a request, for metrics: a route pattern such as
/// `/blog/[id:int]`, never the concrete path, so each route is one series.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RouteLabel(pub(crate) String);

pub(crate) fn label(response: &mut Response, route: impl Into<String>) {
    response.extensions_mut().insert(RouteLabel(route.into()));
}

pub(crate) fn into_transport(response: Response) -> HttpResponse {
    let (parts, body) = response.into_parts();
    let route = parts
        .extensions
        .get::<RouteLabel>()
        .map(|label| label.0.clone());
    let mut converted = HttpResponse::new(parts.status, body).from_route(route);
    converted.headers = parts.headers.into();
    converted
}

/// The host the client addressed: the request target's authority on HTTP/2
/// and HTTP/3, the `Host` header on HTTP/1.1.
pub(crate) fn authority(request: &Request) -> Option<&str> {
    request
        .uri()
        .authority()
        .map(http::uri::Authority::as_str)
        .or_else(|| {
            request
                .headers()
                .get(http::header::HOST)
                .and_then(|value| value.to_str().ok())
        })
}
