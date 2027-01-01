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

use std::borrow::Cow;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use deno_core::{
    Extension, ExtensionFileSource, JsRuntime, ModuleCodeString, ModuleSpecifier, OpState,
    PollEventLoopOptions, RuntimeOptions, v8,
};
use deno_permissions::{PermissionsContainer, RuntimePermissionDescriptorParser};

use crate::bridge::{self, BridgeRequest, Exchanges, PendingResponse, RequestBody};
use crate::command::{self, Plugins};
use crate::loader::BundleModuleLoader;

// `EXTENSION_SOURCES`, written by the build script
include!(concat!(env!("OUT_DIR"), "/extension_sources.rs"));

/// `extensions` with the JavaScript deno_core would read from the source paths
/// recorded at compile time taken from the binary instead, so a server runs on
/// machines that never built it.
fn embedded(extensions: Vec<Extension>) -> Result<Vec<Extension>, RuntimeError> {
    extensions
        .into_iter()
        .map(|mut extension| {
            for files in [
                &mut extension.js_files,
                &mut extension.esm_files,
                &mut extension.lazy_loaded_esm_files,
                &mut extension.lazy_loaded_js_files,
            ] {
                let replaced = files
                    .iter()
                    .map(|file| {
                        if file.is_runtime_loadable() {
                            return Ok(file.clone());
                        }
                        EXTENSION_SOURCES
                            .iter()
                            .find(|(specifier, _)| *specifier == file.specifier)
                            .map(|(_, code)| {
                                ExtensionFileSource::new_computed(file.specifier, Arc::from(*code))
                            })
                            .ok_or(RuntimeError::ExtensionSource(file.specifier))
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                *files = Cow::Owned(replaced);
            }
            Ok(extension)
        })
        .collect()
}

deno_core::extension!(
    spark_bootstrap,
    deps = [deno_webidl, deno_web, deno_crypto, deno_net, deno_fetch],
    ops = [
        bridge::op_spark_request_take,
        bridge::op_spark_request_chunk,
        bridge::op_spark_response_head,
        bridge::op_spark_response_chunk,
        bridge::op_spark_response_end,
        bridge::op_spark_response_error,
        op_spark_environment,
        command::ops::op_spark_invoke,
        command::ops::op_spark_invoke_sync,
    ],
    esm_entry_point = "ext:spark_bootstrap/bootstrap.js",
    esm = [dir "js", "bootstrap.js", "async_local_storage.js", "serve.js"],
    options = {
        environment: Environment,
        plugins: Plugins,
    },
    state = |state, options| {
        state.put(options.environment);
        state.put(options.plugins);
        // Fetch consults the permission container on every request. Server code
        // is trusted application code, so it may reach any host.
        state.put(PermissionsContainer::allow_all(Arc::new(
            RuntimePermissionDescriptorParser::new(sys_traits::impls::RealSys),
        )));
        state.put(Exchanges::default());
    },
);

/// The environment variables application code may read through
/// `process.env`. Only names the deployment allowed are present.
#[derive(Debug, Clone, Default)]
pub(crate) struct Environment(Vec<(String, String)>);

#[deno_core::op2]
#[serde]
fn op_spark_environment(state: &mut OpState) -> Vec<(String, String)> {
    state.borrow::<Environment>().0.clone()
}

/// How an isolate is set up.
#[derive(Debug, Clone, Default)]
pub struct RuntimeSettings {
    /// The most heap one isolate may use. When it runs out, the work in it is
    /// terminated and [`SparkRuntime::heap_exhausted`] reports it, instead of
    /// V8 aborting the whole process.
    pub max_heap_bytes: Option<usize>,
    /// The variables exposed as `process.env`.
    pub environment: Vec<(String, String)>,
    /// The Rust commands JavaScript may call.
    pub plugins: Plugins,
}

/// Stops whatever JavaScript an isolate is running. Usable from any thread.
#[derive(Clone)]
pub struct TerminationHandle(v8::IsolateHandle);

impl TerminationHandle {
    /// Returns `false` when the isolate no longer exists.
    pub fn terminate(&self) -> bool {
        self.0.terminate_execution()
    }
}

/// Takes the bridge's entry point off the global object, where the bootstrap
/// left it, so application code never sees it.
const TAKE_SERVE: &str = "(() => {\n\
     const key = Symbol.for('spark.serve');\n\
     const serve = globalThis[key];\n\
     delete globalThis[key];\n\
     return serve;\n\
     })()";

#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error(transparent)]
    JavaScript(#[from] Box<deno_core::error::JsError>),
    #[error(transparent)]
    Core(#[from] deno_core::error::CoreError),
    #[error("opening the server bundle at {path}: {source}")]
    Bundle {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("'{0}' is not a path the runtime can load")]
    EntryPath(String),
    #[error("the binary does not embed {0}, which an extension of the runtime needs")]
    ExtensionSource(&'static str),
    #[error("{0} is not a function")]
    NotAFunction(&'static str),
    #[error("no request handler has been loaded")]
    NoHandler,
    #[error("the entry module's routeFiles export is not a list of paths: {0}")]
    RouteFiles(String),
    #[error("the entry module's middleware export is not plain data: {0}")]
    Middleware(String),
}

/// What the entry module tells the server about the application, besides its
/// handler.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct EntryExports {
    /// `routeFiles`: the route files, relative to the routes directory.
    pub route_files: Option<Vec<String>>,
    /// `middleware`: how the application's global middleware is matched,
    /// for the framework to read.
    pub middleware: Option<serde_json::Value>,
}

/// One V8 isolate with Spark's web-standard global scope installed.
///
/// A runtime is not `Send`: it lives on one thread for its whole life, and
/// requests reach it through [`SparkRuntime::dispatch`].
pub struct SparkRuntime {
    runtime: JsRuntime,
    serve: v8::Global<v8::Function>,
    handler: Option<v8::Global<v8::Value>>,
    exports: EntryExports,
    heap_exhausted: Arc<AtomicBool>,
}

impl SparkRuntime {
    /// A runtime that can run scripts but loads no application code.
    pub fn new() -> Result<Self, RuntimeError> {
        Self::create(None, &RuntimeSettings::default())
    }

    /// A runtime that loads modules from the server bundle at `root`.
    pub fn with_bundle(root: &Path, settings: &RuntimeSettings) -> Result<Self, RuntimeError> {
        let loader = BundleModuleLoader::new(root, settings.plugins.clone()).map_err(|source| {
            RuntimeError::Bundle {
                path: root.display().to_string(),
                source,
            }
        })?;
        Self::create(Some(Rc::new(loader)), settings)
    }

    fn create(
        loader: Option<Rc<BundleModuleLoader>>,
        settings: &RuntimeSettings,
    ) -> Result<Self, RuntimeError> {
        let create_params = settings
            .max_heap_bytes
            .map(|max| v8::CreateParams::default().heap_limits(0, max));
        let mut runtime = JsRuntime::new(RuntimeOptions {
            module_loader: loader.map(|loader| loader as Rc<dyn deno_core::ModuleLoader>),
            create_params,
            extensions: embedded(vec![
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
                spark_bootstrap::init(
                    Environment(settings.environment.clone()),
                    settings.plugins.clone(),
                ),
            ])?,
            ..Default::default()
        });

        let heap_exhausted = Arc::new(AtomicBool::new(false));
        if settings.max_heap_bytes.is_some() {
            let exhausted = Arc::clone(&heap_exhausted);
            let handle = runtime.v8_isolate().thread_safe_handle();
            runtime.add_near_heap_limit_callback(move |current, _initial| {
                exhausted.store(true, Ordering::Release);
                handle.terminate_execution();
                // A little more room lets the terminated work unwind and be
                // collected; the isolate is replaced right after.
                current.saturating_add(current / 4)
            });
        }

        let serve = runtime.execute_script("[spark:bridge]", TAKE_SERVE)?;
        let serve = as_function(&mut runtime, &serve, "the request bridge")?;
        Ok(Self {
            runtime,
            serve,
            handler: None,
            exports: EntryExports::default(),
            heap_exhausted,
        })
    }

    /// The route files the entry module listed in its `routeFiles` export,
    /// relative to the routes directory.
    pub fn route_files(&self) -> Option<&[String]> {
        self.exports.route_files.as_deref()
    }

    pub fn exports(&self) -> &EntryExports {
        &self.exports
    }

    /// Decrement `load` whenever a dispatched request finishes responding, or
    /// is abandoned because this runtime goes away.
    pub fn count_load_in(&mut self, load: Arc<crate::bridge::Load>) {
        self.runtime
            .op_state()
            .borrow_mut()
            .borrow_mut::<Exchanges>()
            .count_load_in(load);
    }

    pub fn termination_handle(&mut self) -> TerminationHandle {
        TerminationHandle(self.runtime.v8_isolate().thread_safe_handle())
    }

    /// Collect garbage in full and return freed memory to the system, if the
    /// heap is larger than `above` bytes.
    pub fn release_memory(&mut self, above: usize) {
        let isolate = self.runtime.v8_isolate();
        if isolate.get_heap_statistics().total_heap_size() > above {
            isolate.low_memory_notification();
            release_allocator_memory();
        }
    }

    /// Whether the isolate ran into its heap limit. Such an isolate has been
    /// terminated and must be replaced.
    pub fn heap_exhausted(&self) -> bool {
        self.heap_exhausted.load(Ordering::Acquire)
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
        self.run_event_loop().await
    }

    /// Load the server entry module and keep its default export as the
    /// request handler.
    pub async fn load_handler(&mut self, entry: &Path) -> Result<(), RuntimeError> {
        let absolute = entry
            .canonicalize()
            .map_err(|source| RuntimeError::Bundle {
                path: entry.display().to_string(),
                source,
            })?;
        let specifier = ModuleSpecifier::from_file_path(&absolute)
            .map_err(|()| RuntimeError::EntryPath(absolute.display().to_string()))?;
        let module = self.runtime.load_main_es_module(&specifier).await?;
        let evaluation = self.runtime.mod_evaluate(module);
        self.run_event_loop().await?;
        evaluation.await?;

        let namespace = self.runtime.get_module_namespace(module)?;
        let (handler, exports) = {
            deno_core::scope!(scope, &mut self.runtime);
            let namespace = v8::Local::new(scope, namespace);
            let key = v8::String::new(scope, "default").map(Into::into);
            let value = key.and_then(|key| namespace.get(scope, key));
            let handler = match value {
                Some(value) if value.is_function() => v8::Global::new(scope, value),
                _ => {
                    return Err(RuntimeError::NotAFunction(
                        "the entry module's default export",
                    ));
                }
            };
            let key = v8::String::new(scope, "routeFiles").map(Into::into);
            let route_files = match key.and_then(|key| namespace.get(scope, key)) {
                Some(value) if !value.is_undefined() => Some(
                    deno_core::serde_v8::from_v8::<Vec<String>>(scope, value)
                        .map_err(|error| RuntimeError::RouteFiles(error.to_string()))?,
                ),
                _ => None,
            };
            let key = v8::String::new(scope, "middleware").map(Into::into);
            let middleware = match key.and_then(|key| namespace.get(scope, key)) {
                Some(value) if !value.is_undefined() => Some(
                    deno_core::serde_v8::from_v8::<serde_json::Value>(scope, value)
                        .map_err(|error| RuntimeError::Middleware(error.to_string()))?,
                ),
                _ => None,
            };
            (
                handler,
                EntryExports {
                    route_files,
                    middleware,
                },
            )
        };
        self.handler = Some(handler);
        self.exports = exports;
        Ok(())
    }

    /// Start handling a request. The response arrives on the returned
    /// channels while the event loop is driven.
    pub fn dispatch(
        &mut self,
        request: BridgeRequest,
        body: Option<RequestBody>,
    ) -> Result<PendingResponse, RuntimeError> {
        let handler = self.handler.clone().ok_or(RuntimeError::NoHandler)?;
        let (id, pending) = self
            .runtime
            .op_state()
            .borrow_mut()
            .borrow_mut::<Exchanges>()
            .open(request, body);
        let id = {
            deno_core::scope!(scope, &mut self.runtime);
            let id: v8::Local<v8::Value> = v8::Integer::new_from_unsigned(scope, id).into();
            v8::Global::new(scope, id)
        };
        // The bridge catches everything the handler throws and reports it on
        // the exchange, so the call's own promise carries nothing to wait for.
        drop(self.runtime.call_with_args(&self.serve, &[handler, id]));
        Ok(pending)
    }

    pub async fn run_event_loop(&mut self) -> Result<(), RuntimeError> {
        self.runtime
            .run_event_loop(PollEventLoopOptions::default())
            .await?;
        Ok(())
    }
}

fn as_function(
    runtime: &mut JsRuntime,
    value: &v8::Global<v8::Value>,
    what: &'static str,
) -> Result<v8::Global<v8::Function>, RuntimeError> {
    deno_core::scope!(scope, runtime);
    let local = v8::Local::new(scope, value);
    let function =
        v8::Local::<v8::Function>::try_from(local).map_err(|_| RuntimeError::NotAFunction(what))?;
    Ok(v8::Global::new(scope, function))
}

/// Hand the memory the C allocator kept after frees back to the system. V8's
/// own allocations and Rust's both go through it, and it holds on to what a
/// burst of requests freed: on macOS until the system runs short, with glibc
/// for as long as the process lives.
fn release_allocator_memory() {
    #[cfg(target_os = "macos")]
    {
        unsafe extern "C" {
            fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
        }
        // SAFETY: a null zone means every zone and a goal of zero as much as
        // possible; the call only returns pages that hold no allocation.
        unsafe {
            malloc_zone_pressure_relief(std::ptr::null_mut(), 0);
        }
    }
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        // SAFETY: trimming only returns free memory at the top of the heaps
        // and unused pages inside them; live allocations stay where they are.
        unsafe {
            libc::malloc_trim(0);
        }
    }
}
