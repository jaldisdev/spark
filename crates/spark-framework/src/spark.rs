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

//! Spark: a React Server Components framework with its server compiled in.
//!
//! The server is Rust — HTTP/1.1, HTTP/2 and HTTP/3, routing and caching — and
//! application code runs in a pool of embedded V8 isolates.

mod assets;
pub mod attributes;
mod blocking;
pub mod cache;
pub mod cli;
mod compression;
pub mod config;
pub(crate) mod cookie;
pub mod dimensions;
mod dispatch;
pub mod fetch_cache;
mod fetch_commands;
pub mod hosts;
pub mod http;
pub mod images;
mod metrics;
pub mod middleware;
pub mod prerendered;
pub mod route;
pub mod routes;
pub mod rules;
mod server;

/// Rust functions that server JavaScript calls; see [`macro@command`].
pub mod command {
    pub use spark_runtime::command::*;
}
pub use server::{ServeError, Spark, SparkBuilder, SparkServer};
pub use spark_kv as kv;
pub use spark_macros::{command, commands};
pub use spark_router as router;
pub use spark_runtime as runtime;
pub use spark_transport as transport;

/// Pull in the native routes `spark-build` generated for this crate. Expands
/// to a module defining `native()`, for [`SparkBuilder::native`].
#[macro_export]
macro_rules! include_native {
    () => {
        include!(concat!(env!("OUT_DIR"), "/spark_native.rs"));
    };
}
