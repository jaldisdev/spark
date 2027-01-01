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

//! The embedded V8 runtime Spark renders with.
//!
//! Server code gets web-standard APIs only — `fetch`, streams, Web Crypto,
//! URL, encoding, timers — and no Node.js compatibility layer. Everything
//! request-specific reaches JavaScript through Spark's own extensions.

mod bridge;
pub mod command;
mod loader;
mod pool;
mod runtime;

pub use bridge::{BridgeRequest, HandlerError, PendingResponse, RequestBody, ResponseHead};
pub use pool::{PoolConfig, PoolError, RuntimePool};
pub use runtime::{EntryExports, RuntimeError, RuntimeSettings, SparkRuntime, TerminationHandle};
