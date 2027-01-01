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

//! Routes answered by Rust code registered on the builder.

use std::future::Future;
use std::str::FromStr;
use std::sync::Arc;

use http::{HeaderValue, Method, StatusCode};
use spark_router::{
    Conflict, Converters, OrderedRoute, ParsedPattern, PatternError, RouteDefinition, RouteMatch,
    RouteTable, RouterError, order, parse,
};

use crate::http::{self as spark_http, Request, Response};
use crate::middleware::BoxFuture;

/// The parameters a route captured, in the order they appear in its path.
/// Attached to the request as an extension.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Params(Vec<(String, String)>);

impl Params {
    pub fn get(&self, name: &str) -> Option<&str> {
        self.0
            .iter()
            .find(|(candidate, _)| candidate == name)
            .map(|(_, value)| value.as_str())
    }

    /// A parameter converted to `T`.
    pub fn parse<T: FromStr>(&self, name: &str) -> Result<T, ParamError> {
        let value = self
            .get(name)
            .ok_or_else(|| ParamError::Missing(name.to_owned()))?;
        value.parse().map_err(|_| ParamError::Invalid {
            name: name.to_owned(),
            value: value.to_owned(),
        })
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.0
            .iter()
            .map(|(name, value)| (name.as_str(), value.as_str()))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ParamError {
    #[error("the route has no parameter {0:?}")]
    Missing(String),
    #[error("parameter {name:?} has the unusable value {value:?}")]
    Invalid { name: String, value: String },
}

/// Answers the requests one route matches.
pub trait RouteHandler: Send + Sync + 'static {
    fn call(&self, request: Request) -> BoxFuture<'_, Response>;
}

impl<F, Fut> RouteHandler for F
where
    F: Fn(Request) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Response> + Send + 'static,
{
    fn call(&self, request: Request) -> BoxFuture<'_, Response> {
        Box::pin(self(request))
    }
}

#[derive(Debug, thiserror::Error)]
pub enum RouteRegistrationError {
    #[error(transparent)]
    Pattern(#[from] PatternError),
    #[error(transparent)]
    Router(#[from] RouterError),
    #[error(transparent)]
    Conflict(#[from] Conflict),
}

pub(crate) struct RegisteredRoute {
    pub(crate) methods: Vec<Method>,
    pub(crate) pattern: String,
    pub(crate) handler: Arc<dyn RouteHandler>,
}

pub(crate) struct NativeRoutes {
    table: RouteTable,
    handlers: Vec<Arc<dyn RouteHandler>>,
    /// Per route, whether its pattern is only fixed text.
    fixed: Vec<bool>,
    /// Per route, the pattern as it was registered, for metrics.
    patterns: Vec<String>,
}

pub(crate) enum Routed {
    Answered(Response),
    Unmatched(Request),
}

impl NativeRoutes {
    pub(crate) fn new(
        routes: Vec<RegisteredRoute>,
        converters: &Converters,
    ) -> Result<Self, RouteRegistrationError> {
        let parsed: Vec<ParsedPattern> = routes
            .iter()
            .map(|route| parse(&route.pattern, converters))
            .collect::<Result<_, _>>()?;
        let methods: Vec<Vec<String>> = routes
            .iter()
            .map(|route| {
                route
                    .methods
                    .iter()
                    .map(|method| method.as_str().to_owned())
                    .collect()
            })
            .collect();
        let described: Vec<OrderedRoute<'_>> = routes
            .iter()
            .zip(&parsed)
            .zip(&methods)
            .map(|((route, pattern), methods)| OrderedRoute {
                written: &route.pattern,
                pattern,
                methods,
            })
            .collect();
        // The most specific route is inserted first, so it is tried first
        // whatever order the routes were registered in.
        let sequence = order(&described)?;

        let mut table = RouteTable::new();
        for index in sequence {
            let (Some(pattern), Some(methods)) = (parsed.get(index), methods.get(index)) else {
                continue;
            };
            let id = u64::try_from(index).unwrap_or(u64::MAX);
            table.insert(
                RouteDefinition::new(id, &pattern.matcher_path, methods.clone())
                    .with_parameters(pattern.parameters.clone()),
            )?;
            if let Some(shorter) = &pattern.without_optional_tail {
                table.insert(RouteDefinition::new(id, shorter, methods.clone()))?;
            }
        }
        let fixed = parsed
            .iter()
            .map(|pattern| pattern.parameters.is_empty())
            .collect();
        let patterns = routes.iter().map(|route| route.pattern.clone()).collect();
        let handlers = routes.into_iter().map(|route| route.handler).collect();
        Ok(Self {
            patterns,
            table,
            handlers,
            fixed,
        })
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.handlers.is_empty()
    }

    /// Whether a route made only of fixed text answers `path`.
    pub(crate) fn answers_exactly(&self, method: &str, path: &str) -> bool {
        match self.table.find(method, path) {
            RouteMatch::Found { route_id, .. } => usize::try_from(route_id)
                .ok()
                .and_then(|index| self.fixed.get(index))
                .is_some_and(|fixed| *fixed),
            RouteMatch::MethodNotAllowed { .. } | RouteMatch::NotFound => false,
        }
    }

    pub(crate) async fn route(&self, mut request: Request) -> Routed {
        let matched = self
            .table
            .find(request.method().as_str(), request.uri().path());
        match matched {
            RouteMatch::Found {
                route_id,
                parameters,
            } => {
                let handler = usize::try_from(route_id)
                    .ok()
                    .and_then(|index| self.handlers.get(index));
                match handler {
                    Some(handler) => {
                        request.extensions_mut().insert(Params(parameters));
                        let mut response = handler.call(request).await;
                        if let Some(pattern) = usize::try_from(route_id)
                            .ok()
                            .and_then(|index| self.patterns.get(index))
                        {
                            spark_http::label(&mut response, pattern.clone());
                        }
                        Routed::Answered(response)
                    }
                    None => Routed::Unmatched(request),
                }
            }
            RouteMatch::MethodNotAllowed { allowed } => {
                let mut response =
                    spark_http::text(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed\n");
                if let Ok(allow) = HeaderValue::from_str(&allowed.join(", ")) {
                    response.headers_mut().insert(http::header::ALLOW, allow);
                }
                Routed::Answered(response)
            }
            RouteMatch::NotFound => Routed::Unmatched(request),
        }
    }
}
