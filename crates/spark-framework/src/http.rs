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

//! The request and response types middleware and native routes work with:
//! the `http` crate's, with Spark's body types.

use std::net::SocketAddr;

use bytes::Bytes;
use http::StatusCode;
use sha2::{Digest, Sha256};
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

/// `response` with an entity tag, answered as `304 Not Modified` when the
/// request's `If-None-Match` shows the client already has it.
///
/// A response without an `ETag` is tagged with a hash of its body, which is
/// only possible for a body held in memory; give a streamed or file body its
/// own `ETag` before calling this. Only a successful answer to `GET` or `HEAD`
/// is ever replaced.
pub fn conditional(request: &Request, mut response: Response) -> Response {
    let method = request.method();
    if (method != http::Method::GET && method != http::Method::HEAD)
        || !response.status().is_success()
    {
        return response;
    }
    if !response.headers().contains_key(http::header::ETAG)
        && let Body::Bytes(body) = response.body()
    {
        match http::HeaderValue::from_str(&entity_tag(body)) {
            Ok(tag) => {
                response.headers_mut().insert(http::header::ETAG, tag);
            }
            Err(error) => {
                tracing::error!(%error, "an entity tag is not a valid header value");
                return response;
            }
        }
    }
    let Some(tag) = response
        .headers()
        .get(http::header::ETAG)
        .and_then(|tag| tag.to_str().ok())
    else {
        return response;
    };
    if !matches_none(request.headers(), tag) {
        return response;
    }

    let (parts, _) = response.into_parts();
    let mut not_modified = http::Response::new(Body::Empty);
    *not_modified.status_mut() = StatusCode::NOT_MODIFIED;
    *not_modified.extensions_mut() = parts.extensions;
    // The headers a 304 carries over from the response it stands for.
    for name in [
        http::header::CACHE_CONTROL,
        http::header::CONTENT_LOCATION,
        http::header::DATE,
        http::header::ETAG,
        http::header::EXPIRES,
        http::header::VARY,
    ] {
        for value in parts.headers.get_all(&name) {
            not_modified
                .headers_mut()
                .append(name.clone(), value.clone());
        }
    }
    not_modified
}

/// A strong tag for `body`. Compression weakens it on the way out.
fn entity_tag(body: &[u8]) -> String {
    let digest = Sha256::digest(body);
    let hex: String = digest
        .iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("\"{hex}\"")
}

/// Whether `If-None-Match` names `tag`, compared weakly as that header always
/// is.
fn matches_none(headers: &http::HeaderMap, tag: &str) -> bool {
    let opaque = |tag: &str| tag.trim_start_matches("W/").to_owned();
    let tag = opaque(tag);
    headers
        .get_all(http::header::IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .any(|candidate| candidate == "*" || opaque(candidate) == tag)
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

#[cfg(test)]
mod tests {
    use super::*;

    fn get(if_none_match: Option<&str>) -> Request {
        let mut request = http::Request::new(RequestBody::Empty);
        if let Some(value) = if_none_match {
            request.headers_mut().insert(
                http::header::IF_NONE_MATCH,
                http::HeaderValue::from_str(value).expect("a valid header value"),
            );
        }
        request
    }

    fn strings() -> Response {
        let mut response = text(StatusCode::OK, "{}");
        response.headers_mut().insert(
            http::header::CACHE_CONTROL,
            http::HeaderValue::from_static("public, max-age=300"),
        );
        response
    }

    #[test]
    fn a_body_in_memory_is_tagged_with_its_hash() {
        let response = conditional(&get(None), strings());
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(http::header::ETAG)
                .and_then(|tag| tag.to_str().ok()),
            Some(entity_tag(b"{}").as_str())
        );
    }

    #[test]
    fn a_current_copy_is_answered_with_not_modified() {
        let tag = entity_tag(b"{}");
        for value in [
            tag.clone(),
            format!("W/{tag}"),
            format!("\"other\", W/{tag}"),
            "*".to_owned(),
        ] {
            let response = conditional(&get(Some(&value)), strings());
            assert_eq!(response.status(), StatusCode::NOT_MODIFIED, "{value}");
            let headers = response.headers();
            assert!(headers.contains_key(http::header::ETAG));
            assert!(headers.contains_key(http::header::CACHE_CONTROL));
            assert!(!headers.contains_key(http::header::CONTENT_TYPE));
        }
        let response = conditional(&get(Some("\"other\"")), strings());
        assert_eq!(response.status(), StatusCode::OK);
    }

    #[test]
    fn only_successful_reads_are_replaced() {
        let mut post = get(Some("*"));
        *post.method_mut() = http::Method::POST;
        assert_eq!(conditional(&post, strings()).status(), StatusCode::OK);
        let missing = text(StatusCode::NOT_FOUND, "Not Found\n");
        assert_eq!(
            conditional(&get(Some("*")), missing).status(),
            StatusCode::NOT_FOUND
        );
    }
}
