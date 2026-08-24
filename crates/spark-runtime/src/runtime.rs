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

use deno_core::{JsRuntime, ModuleCodeString, RuntimeOptions};
use deno_permissions::{PermissionsContainer, RuntimePermissionDescriptorParser};

deno_core::extension!(
    spark_bootstrap,
    deps = [deno_webidl, deno_web, deno_crypto, deno_net, deno_fetch],
    esm_entry_point = "ext:spark_bootstrap/bootstrap.js",
    esm = [dir "js", "bootstrap.js", "async_local_storage.js"],
    state = |state| {
        // Fetch consults the permission container on every request. Server code
        // is trusted application code, so it may reach any host.
        state.put(PermissionsContainer::allow_all(Arc::new(
            RuntimePermissionDescriptorParser::new(sys_traits::impls::RealSys),
        )));
    },
);

#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error(transparent)]
    JavaScript(#[from] Box<deno_core::error::JsError>),
    #[error(transparent)]
    Core(#[from] deno_core::error::CoreError),
}

/// One V8 isolate with Spark's web-standard global scope installed.
pub struct SparkRuntime {
    runtime: JsRuntime,
}

impl SparkRuntime {
    pub fn new() -> Self {
        let runtime = JsRuntime::new(RuntimeOptions {
            extensions: vec![
                deno_webidl::deno_webidl::init(),
                deno_web::deno_web::init(
                    Arc::new(deno_web::BlobStore::default()),
                    None,
                    false,
                    deno_web::InMemoryBroadcastChannel::default(),
                ),
                deno_crypto::deno_crypto::init(None),
                deno_net::deno_net::init(None, None),
                deno_fetch::deno_fetch::init(deno_fetch::Options::default()),
                spark_bootstrap::init(),
            ],
            ..Default::default()
        });
        Self { runtime }
    }

    /// Evaluate a classic script and drive the event loop until everything it
    /// started has settled.
    pub async fn run_script(
        &mut self,
        name: &'static str,
        source: impl Into<String>,
    ) -> Result<(), RuntimeError> {
        self.runtime
            .execute_script(name, ModuleCodeString::from(source.into()))?;
        self.runtime.run_event_loop(Default::default()).await?;
        Ok(())
    }
}

impl Default for SparkRuntime {
    fn default() -> Self {
        Self::new()
    }
}
