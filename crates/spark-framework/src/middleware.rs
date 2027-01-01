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

//! Rust middleware: code that wraps the rest of the request pipeline.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use crate::blocking::Excluded;
use crate::http::{Request, Response};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Wraps everything after it. Call `next.run(request)` to continue; return
/// without calling it to answer on the spot. Registered with
/// [`crate::SparkBuilder::middleware`], outermost first.
pub trait Middleware: Send + Sync + 'static {
    fn handle(&self, request: Request, next: Next) -> BoxFuture<'_, Response>;
}

/// What comes after a middleware: the remaining middleware, then the
/// application.
#[derive(Clone)]
pub struct Next {
    chain: Arc<[Arc<dyn Middleware>]>,
    position: usize,
    terminal: Arc<dyn Terminal>,
}

impl Next {
    pub(crate) fn start(chain: Arc<[Arc<dyn Middleware>]>, terminal: Arc<dyn Terminal>) -> Self {
        Self {
            chain,
            position: 0,
            terminal,
        }
    }

    pub async fn run(self, request: Request) -> Response {
        // What follows is not the calling middleware's own work, should a
        // poll of it be timed (`crate::blocking`).
        Excluded::new(async move {
            match self.chain.get(self.position).map(Arc::clone) {
                Some(middleware) => {
                    let next = Self {
                        position: self.position + 1,
                        ..self
                    };
                    middleware.handle(request, next).await
                }
                None => self.terminal.respond(request).await,
            }
        })
        .await
    }
}

/// The end of the middleware chain.
pub(crate) trait Terminal: Send + Sync + 'static {
    fn respond(&self, request: Request) -> BoxFuture<'_, Response>;
}

/// Middleware from an async closure:
///
/// ```ignore
/// Spark::builder().middleware(from_fn(|request, next| async move {
///     let mut response = next.run(request).await;
///     response.headers_mut().insert("x-frame-options", HeaderValue::from_static("DENY"));
///     response
/// }))
/// ```
pub fn from_fn<F, Fut>(function: F) -> FunctionMiddleware<F>
where
    F: Fn(Request, Next) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Response> + Send + 'static,
{
    FunctionMiddleware(function)
}

pub struct FunctionMiddleware<F>(F);

impl<F, Fut> Middleware for FunctionMiddleware<F>
where
    F: Fn(Request, Next) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Response> + Send + 'static,
{
    fn handle(&self, request: Request, next: Next) -> BoxFuture<'_, Response> {
        Box::pin((self.0)(request, next))
    }
}
