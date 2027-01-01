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

//! Cookies for native route handlers and middleware.
//!
//! ```ignore
//! use spark::route::{Cookie, Next, Request, Response, SameSite, cookie, set_cookie};
//!
//! pub async fn middleware(mut request: Request, next: Next) -> Response {
//!     if cookie(&request, "theme").is_none() {
//!         // Sent with the response, and seen by everything after this.
//!         set_cookie(&mut request, Cookie::new("theme", "dark").same_site(SameSite::Lax)).ok();
//!     }
//!     next.run(request).await
//! }
//! ```
//!
//! Values are percent-encoded as JavaScript's `encodeURIComponent` does and
//! decoded when read, as `cookies()` in server components does.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime};

use http::{HeaderValue, header};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};

use crate::http::{Request, Response};
use crate::route::{Error, Result};

/// What `encodeURIComponent` leaves as it is.
pub(crate) const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// Whether a browser sends a cookie with requests from other sites.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SameSite {
    Strict,
    Lax,
    None,
}

/// A cookie to set, with the attributes of its `Set-Cookie` header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cookie {
    name: String,
    value: String,
    path: String,
    domain: Option<String>,
    max_age: Option<Duration>,
    expires: Option<SystemTime>,
    http_only: bool,
    secure: bool,
    same_site: Option<SameSite>,
    partitioned: bool,
}

impl Cookie {
    /// A cookie for the whole site (`Path=/`) that lasts the browser session.
    pub fn new(name: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            value: value.into(),
            path: "/".to_owned(),
            domain: None,
            max_age: None,
            expires: None,
            http_only: false,
            secure: false,
            same_site: None,
            partitioned: false,
        }
    }

    /// What removes the cookie `name`: empty, and expired. Give it the path
    /// and domain the cookie was set with.
    pub fn removal(name: impl Into<String>) -> Self {
        Self {
            max_age: Some(Duration::ZERO),
            expires: Some(SystemTime::UNIX_EPOCH),
            ..Self::new(name, "")
        }
    }

    #[must_use]
    pub fn path(mut self, path: impl Into<String>) -> Self {
        self.path = path.into();
        self
    }

    #[must_use]
    pub fn domain(mut self, domain: impl Into<String>) -> Self {
        self.domain = Some(domain.into());
        self
    }

    /// How long the cookie lasts, in whole seconds.
    #[must_use]
    pub fn max_age(mut self, max_age: Duration) -> Self {
        self.max_age = Some(max_age);
        self
    }

    #[must_use]
    pub fn expires(mut self, expires: SystemTime) -> Self {
        self.expires = Some(expires);
        self
    }

    #[must_use]
    pub fn http_only(mut self, http_only: bool) -> Self {
        self.http_only = http_only;
        self
    }

    #[must_use]
    pub fn secure(mut self, secure: bool) -> Self {
        self.secure = secure;
        self
    }

    #[must_use]
    pub fn same_site(mut self, same_site: SameSite) -> Self {
        self.same_site = Some(same_site);
        self
    }

    #[must_use]
    pub fn partitioned(mut self, partitioned: bool) -> Self {
        self.partitioned = partitioned;
        self
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn value(&self) -> &str {
        &self.value
    }

    /// Whether the cookie removes itself as soon as the browser takes it.
    fn is_removal(&self) -> bool {
        self.max_age == Some(Duration::ZERO)
            || self
                .expires
                .is_some_and(|expires| expires <= SystemTime::now())
    }

    /// The value of its `Set-Cookie` header.
    pub fn header_value(&self) -> Result<HeaderValue> {
        if !is_token(&self.name) {
            return Err(Error::internal(format!(
                "{:?} is not a valid cookie name",
                self.name
            )));
        }
        let mut header = format!(
            "{}={}; Path={}",
            self.name,
            utf8_percent_encode(&self.value, COMPONENT),
            self.path
        );
        if let Some(domain) = &self.domain {
            header.push_str(&format!("; Domain={domain}"));
        }
        if let Some(max_age) = self.max_age {
            header.push_str(&format!("; Max-Age={}", max_age.as_secs()));
        }
        if let Some(expires) = self.expires {
            header.push_str(&format!("; Expires={}", httpdate::fmt_http_date(expires)));
        }
        if self.http_only {
            header.push_str("; HttpOnly");
        }
        if self.secure {
            header.push_str("; Secure");
        }
        if let Some(same_site) = self.same_site {
            header.push_str(match same_site {
                SameSite::Strict => "; SameSite=Strict",
                SameSite::Lax => "; SameSite=Lax",
                SameSite::None => "; SameSite=None",
            });
        }
        if self.partitioned {
            header.push_str("; Partitioned");
        }
        HeaderValue::from_str(&header).map_err(|error| {
            Error::internal(format!(
                "the cookie {:?} cannot be sent in a header: {error}",
                self.name
            ))
        })
    }
}

/// A cookie name: an HTTP token (RFC 6265, RFC 9110).
fn is_token(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
}

/// The cookies the request carries, as name and decoded value, in the order
/// they were sent; the first of a name counts, as the browser sends the most
/// specific first.
pub fn cookies(request: &Request) -> Vec<(String, String)> {
    let mut found: Vec<(String, String)> = Vec::new();
    for header in request.headers().get_all(header::COOKIE) {
        let Ok(header) = header.to_str() else {
            continue;
        };
        for pair in header.split(';') {
            let Some((name, value)) = pair.split_once('=') else {
                continue;
            };
            let name = name.trim();
            if name.is_empty() || found.iter().any(|(known, _)| known == name) {
                continue;
            }
            let value = value.trim();
            // A value that is not valid percent-encoding is kept as it was
            // sent, as `cookies()` in server components keeps it.
            let decoded = percent_decode_str(value)
                .decode_utf8()
                .map_or_else(|_| value.to_owned(), |decoded| decoded.into_owned());
            found.push((name.to_owned(), decoded));
        }
    }
    found
}

/// The decoded value of the cookie `name`, if the request carries it.
pub fn cookie(request: &Request, name: &str) -> Option<String> {
    cookies(request)
        .into_iter()
        .find(|(candidate, _)| candidate == name)
        .map(|(_, value)| value)
}

/// The cookies set during one request, sent with its response.
#[derive(Clone, Default)]
pub(crate) struct PendingCookies(Arc<Mutex<Vec<Cookie>>>);

impl PendingCookies {
    /// Put the cookies set during the request on its response, ahead of
    /// those the response sets itself: what answered last decides.
    pub(crate) fn apply(&self, response: &mut Response) {
        let pending = std::mem::take(&mut *self.0.lock().unwrap_or_else(PoisonError::into_inner));
        if pending.is_empty() {
            return;
        }
        let headers = response.headers_mut();
        let own: Vec<HeaderValue> = headers
            .get_all(header::SET_COOKIE)
            .iter()
            .cloned()
            .collect();
        headers.remove(header::SET_COOKIE);
        for cookie in &pending {
            match cookie.header_value() {
                Ok(value) => {
                    headers.append(header::SET_COOKIE, value);
                }
                // Checked when it was set.
                Err(error) => {
                    tracing::error!(cookie = cookie.name, status = %error.status(), "a cookie set during the request could not be sent")
                }
            }
        }
        for value in own {
            headers.append(header::SET_COOKIE, value);
        }
    }
}

/// Set `cookie`: it is sent with the response, and everything that handles
/// the request after this sees it in the request's cookies, `cookies()` in
/// server components included. A [`Cookie::removal`] removes it there.
pub fn set_cookie(request: &mut Request, cookie: Cookie) -> Result<()> {
    cookie.header_value()?;
    let mut carried = cookies(request);
    carried.retain(|(name, _)| *name != cookie.name);
    if !cookie.is_removal() {
        carried.push((cookie.name.clone(), cookie.value.clone()));
    }
    let headers = request.headers_mut();
    headers.remove(header::COOKIE);
    if !carried.is_empty() {
        let joined = carried
            .iter()
            .map(|(name, value)| format!("{name}={}", utf8_percent_encode(value, COMPONENT)))
            .collect::<Vec<_>>()
            .join("; ");
        let value = HeaderValue::from_str(&joined).map_err(|error| {
            Error::internal(format!(
                "the request's cookies cannot be carried in a header: {error}"
            ))
        })?;
        headers.insert(header::COOKIE, value);
    }
    let pending = request
        .extensions()
        .get::<PendingCookies>()
        .cloned()
        .ok_or_else(|| Error::internal("the request did not come through Spark's pipeline"))?;
    let mut pending = pending.0.lock().unwrap_or_else(PoisonError::into_inner);
    pending.retain(|set| {
        set.name != cookie.name || set.path != cookie.path || set.domain != cookie.domain
    });
    pending.push(cookie);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{Body, RequestBody};

    fn request(cookies: &str) -> Request {
        let mut request = http::Request::new(RequestBody::Empty);
        request.headers_mut().insert(
            header::COOKIE,
            HeaderValue::from_str(cookies).expect("valid header"),
        );
        request.extensions_mut().insert(PendingCookies::default());
        request
    }

    #[test]
    fn reads_decoded_values_and_the_first_of_a_name() {
        let request = request("a=1; b=caf%C3%A9; a=2; bad=%E0%A4%A; =x");
        assert_eq!(cookie(&request, "a").as_deref(), Some("1"));
        assert_eq!(cookie(&request, "b").as_deref(), Some("café"));
        assert_eq!(cookie(&request, "bad").as_deref(), Some("%E0%A4%A"));
        assert_eq!(cookie(&request, "missing"), None);
    }

    #[test]
    fn serialises_as_server_components_do() -> Result<()> {
        let cookie = Cookie::new("sid", "a b;c")
            .domain("example.com")
            .max_age(Duration::from_secs(3600))
            .http_only(true)
            .secure(true)
            .same_site(SameSite::Lax)
            .partitioned(true);
        assert_eq!(
            cookie.header_value()?,
            "sid=a%20b%3Bc; Path=/; Domain=example.com; Max-Age=3600; HttpOnly; Secure; SameSite=Lax; Partitioned"
        );
        assert_eq!(
            Cookie::removal("sid").header_value()?,
            "sid=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT"
        );
        Ok(())
    }

    #[test]
    fn refuses_a_name_that_is_not_a_token() {
        assert!(Cookie::new("a b", "1").header_value().is_err());
        assert!(Cookie::new("", "1").header_value().is_err());
    }

    #[test]
    fn setting_carries_the_cookie_on_and_sends_it() -> Result<()> {
        let mut request = request("keep=1; sid=old");
        set_cookie(&mut request, Cookie::new("sid", "new value"))?;
        set_cookie(&mut request, Cookie::new("theme", "dark"))?;
        set_cookie(&mut request, Cookie::removal("keep"))?;
        assert_eq!(
            request
                .headers()
                .get(header::COOKIE)
                .map(HeaderValue::as_bytes),
            Some(&b"sid=new%20value; theme=dark"[..])
        );
        assert_eq!(cookie(&request, "sid").as_deref(), Some("new value"));

        let pending = request
            .extensions()
            .get::<PendingCookies>()
            .cloned()
            .ok_or_else(|| Error::internal("no pending cookies"))?;
        let mut response = http::Response::new(Body::Empty);
        response.headers_mut().append(
            header::SET_COOKIE,
            HeaderValue::from_static("theme=light; Path=/"),
        );
        pending.apply(&mut response);
        let sent: Vec<&[u8]> = response
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .map(HeaderValue::as_bytes)
            .collect();
        assert_eq!(
            sent,
            [
                &b"sid=new%20value; Path=/"[..],
                b"theme=dark; Path=/",
                b"keep=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
                b"theme=light; Path=/",
            ]
        );
        Ok(())
    }

    #[test]
    fn setting_the_same_cookie_again_sends_it_once() -> Result<()> {
        let mut request = request("");
        set_cookie(&mut request, Cookie::new("sid", "1"))?;
        set_cookie(&mut request, Cookie::new("sid", "2"))?;
        let pending = request
            .extensions()
            .get::<PendingCookies>()
            .cloned()
            .ok_or_else(|| Error::internal("no pending cookies"))?;
        let mut response = http::Response::new(Body::Empty);
        pending.apply(&mut response);
        let sent: Vec<&[u8]> = response
            .headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .map(HeaderValue::as_bytes)
            .collect();
        assert_eq!(sent, [&b"sid=2; Path=/"[..]]);
        Ok(())
    }
}
