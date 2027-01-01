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

//! Choosing the route tree in Rust middleware.
//!
//! Configured hosts pick their tree by name. Some hosts cannot be configured:
//! a customer's own domain, say, known only to a registry looked up while the
//! request is answered. Rust middleware assigns such requests a tree itself;
//! `hosts: { standalone: [] }` in `spark.config.ts` declares one that only
//! middleware assigns.
//!
//! ```ignore
//! pub async fn middleware(mut request: Request, next: Next) -> Response {
//!     if let Some(site) = registry.site_for(&request).await {
//!         spark::hosts::answer_with(&mut request, "standalone");
//!         spark::attributes::set(&mut request, "site", &site)?;
//!     }
//!     next.run(request).await
//! }
//! ```

use crate::http::Request;

#[derive(Debug, Clone)]
pub(crate) struct AssignedTree(String);

/// Answer `request` from the route tree named `tree` (its directory under
/// `src/app`), whatever its host. A name no tree has leaves the request
/// without routes, and is logged.
pub fn answer_with(request: &mut Request, tree: impl Into<String>) {
    request.extensions_mut().insert(AssignedTree(tree.into()));
}

/// The tree middleware assigned `request`, if any.
pub(crate) fn assigned(request: &Request) -> Option<&str> {
    request
        .extensions()
        .get::<AssignedTree>()
        .map(|AssignedTree(tree)| tree.as_str())
}
