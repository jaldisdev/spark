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

use std::any::{Any, TypeId};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use tokio::task::JoinHandle;

use spark_runtime::command::{
    Command, CommandCall, CommandError, Plugin, PluginError, Plugins, Signature,
};
use spark_runtime::{PoolConfig, PoolError, RuntimePool};
use spark_transport::config::{ConfigError, ServerConfig};
use spark_transport::lifecycle::drain::{DrainCoordinator, DrainOutcome};
use spark_transport::lifecycle::signals::ShutdownController;
use spark_transport::transport::accept::{self, BindError, ServeError as TransportServeError};
use spark_transport::transport::tls::{TlsError, TlsMaterial};

use crate::assets::StaticAssets;
use crate::cache::Invalidations;
use crate::config::{AppConfig, AppConfigError};
use crate::dispatch::{Application, ErrorPages, Pipeline};
use crate::fetch_cache::{FetchCache, FetchCacheError, FetchCacheSettings};
use crate::fetch_commands;
use crate::images::{DiskCache, ImageBackend, ImageService, LocalSource, RustImages};
use crate::middleware::Middleware;
use crate::prerendered::Prerendered;
use crate::route::{Native, Shared};
use crate::routes::{NativeRoutes, RegisteredRoute, RouteHandler, RouteRegistrationError};
use crate::rules::{MiddlewareMatchers, RuleError, Rules};
use http::Method;
use spark_kv::{Kv, KvError};
use spark_router::manifest::{Manifest, ManifestError, discover};
use spark_router::resolve::{Resolver, ResolverError};
use spark_router::{Converter, Converters};

/// Where server JavaScript finds the build of the browser code, in `process.env`.
const BUILD_ID_VARIABLE: &str = "SPARK_BUILD_ID";

#[derive(Debug, thiserror::Error)]
pub enum ServeError {
    #[error("no server bundle was configured")]
    NoBundle,
    #[error("opening the client assets at {path}: {source}")]
    ClientAssets {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error(transparent)]
    Config(#[from] ConfigError),
    #[error("spark.config: {0}")]
    AppConfig(#[from] AppConfigError),
    #[error(transparent)]
    Rules(#[from] RuleError),
    #[error(transparent)]
    Kv(#[from] KvError),
    #[error(transparent)]
    FetchCache(#[from] FetchCacheError),
    #[error("the converter {0:?} is registered in Rust and configured in spark.config")]
    ConverterTwice(String),
    #[error(transparent)]
    Pool(#[from] PoolError),
    #[error(transparent)]
    Bind(#[from] BindError),
    #[error(transparent)]
    Tls(#[from] TlsError),
    #[error(transparent)]
    Transport(#[from] TransportServeError),
    #[error("watching for termination signals: {0}")]
    Signals(std::io::Error),
    #[error("the server task failed: {0}")]
    Startup(String),
    #[error(transparent)]
    Plugin(#[from] PluginError),
    #[error(transparent)]
    Route(#[from] RouteRegistrationError),
    #[error("reading the error pages in {path}: {source}")]
    ErrorPages {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("the route tree is invalid: {0}")]
    Manifest(#[from] ManifestError),
    #[error(transparent)]
    Resolver(#[from] ResolverError),
    #[error("writing the plugin declarations to {path}: {source}")]
    Declarations {
        path: String,
        #[source]
        source: std::io::Error,
    },
}

pub struct Spark;

/// The route tree, for the framework's own commands; filled in once the
/// isolates have reported the application's route files.
#[derive(Clone, Default)]
struct RouteLookup(Arc<OnceLock<Arc<Resolver>>>);

/// Commands the framework's JavaScript calls itself, as `spark:plugin/spark`.
fn framework_plugin(
    routes: &RouteLookup,
    invalidations: &Arc<Invalidations>,
    fetch_cache: &Arc<FetchCache>,
) -> Plugin {
    let resolve = Command {
        name: "resolve",
        // Middleware that rewrites asks which route the new path leads to.
        call: CommandCall::Sync(Arc::new(|context, parameters| {
            let lookup = context.state::<RouteLookup>()?;
            let path = match parameters.first() {
                Some(serde_json::Value::String(path)) => path.clone(),
                _ => {
                    return Err(CommandError::new(
                        "resolve takes a path, and the tree to resolve it in",
                    ));
                }
            };
            // The rewritten request is for the same host as the original, and
            // stays in the tree the original was answered from.
            let host = context.request().and_then(|request| {
                http::Uri::try_from(request.url.as_str())
                    .ok()
                    .and_then(|url| url.host().map(str::to_ascii_lowercase))
            });
            let tree = match parameters.get(1) {
                Some(serde_json::Value::String(tree)) if !tree.is_empty() => Some(tree.clone()),
                _ => None,
            };
            let plan = lookup
                .0
                .get()
                .and_then(|resolver| resolver.resolve_in(&path, host.as_deref(), tree.as_deref()));
            serde_json::to_value(plan).map_err(|error| {
                CommandError::new(format!("the plan could not be serialized: {error}"))
            })
        })),
        signature: Signature {
            parameters: vec![
                ("path".to_owned(), "string".to_owned()),
                ("tree".to_owned(), "string | null".to_owned()),
            ],
            returns: "unknown".to_owned(),
        },
    };
    let invalidate = Command {
        name: "invalidate",
        // `revalidateTag` and `revalidatePath`.
        // With `expire` (seconds), softly: data is served stale while it is
        // fetched again, for at most that long.
        call: CommandCall::Async(Arc::new(|context, parameters| {
            Box::pin(async move {
                let invalidations = context.state::<Arc<Invalidations>>()?;
                let mut parameters = parameters.into_iter();
                let tags: Vec<String> =
                    serde_json::from_value(parameters.next().unwrap_or_default())
                        .map_err(|_| CommandError::new("invalidate takes a list of tags"))?;
                let expire: Option<u64> = serde_json::from_value(
                    parameters.next().unwrap_or_default(),
                )
                .map_err(|_| CommandError::new("invalidate takes seconds to expire, or null"))?;
                let invalidated = match expire {
                    None | Some(0) => invalidations.invalidate(&tags).await,
                    Some(seconds) => {
                        invalidations
                            .invalidate_stale(&tags, std::time::Duration::from_secs(seconds))
                            .await
                    }
                };
                invalidated.map_err(|error| CommandError::new(error.to_string()))?;
                Ok(serde_json::Value::Null)
            })
        })),
        signature: Signature {
            parameters: vec![
                ("tags".to_owned(), "string[]".to_owned()),
                ("expire".to_owned(), "number | null".to_owned()),
            ],
            returns: "void".to_owned(),
        },
    };
    Plugin::new("spark")
        .state(routes.clone())
        .state(Arc::clone(invalidations))
        .state(Arc::clone(fetch_cache))
        .commands([resolve, invalidate])
        .commands(fetch_commands::commands())
}

impl Spark {
    pub fn builder() -> SparkBuilder {
        SparkBuilder::default()
    }
}

#[derive(Default)]
pub struct SparkBuilder {
    server: ServerConfig,
    bundle: Option<(PathBuf, PathBuf)>,
    client_assets: Option<PathBuf>,
    error_pages: Option<PathBuf>,
    isolates: Option<usize>,
    plugins: Vec<Plugin>,
    declarations: Option<PathBuf>,
    middleware: Vec<Arc<dyn Middleware>>,
    routes: Vec<RegisteredRoute>,
    converters: Converters,
    config: AppConfig,
    kv: Option<Kv>,
    fetch_cache: FetchCacheSettings,
    native: Native,
    state: HashMap<TypeId, Arc<dyn Any + Send + Sync>>,
    images: Option<Arc<dyn ImageBackend>>,
    image_origin: Option<String>,
    image_cache: Option<PathBuf>,
    prerendered: Option<PathBuf>,
    prerendering: bool,
    blocking: Option<std::time::Duration>,
}

impl SparkBuilder {
    pub fn server(mut self, server: ServerConfig) -> Self {
        self.server = server;
        self
    }

    /// The built server bundle and its entry module, whose default export
    /// answers requests.
    pub fn bundle(mut self, root: impl Into<PathBuf>, entry: impl Into<PathBuf>) -> Self {
        self.bundle = Some((root.into(), entry.into()));
        self
    }

    /// The directory of built browser files, served as they are.
    pub fn client_assets(mut self, root: impl Into<PathBuf>) -> Self {
        self.client_assets = Some(root.into());
        self
    }

    /// Add Rust middleware. Each call adds one layer inside the previous ones:
    /// the first registered sees a request first and its response last.
    pub fn middleware(mut self, middleware: impl Middleware) -> Self {
        self.middleware.push(Arc::new(middleware));
        self
    }

    /// Answer `methods` on `pattern` with Rust. Patterns use Spark's route
    /// syntax (`/api/users/[id:int]`); captured values are in the request's
    /// [`Params`](crate::routes::Params) extension. Native routes are tried
    /// after static files and before the application.
    pub fn route(
        mut self,
        methods: impl IntoIterator<Item = Method>,
        pattern: impl Into<String>,
        handler: impl RouteHandler,
    ) -> Self {
        self.routes.push(RegisteredRoute {
            methods: methods.into_iter().collect(),
            pattern: pattern.into(),
            handler: Arc::new(handler),
        });
        self
    }

    /// The key-value store: Redis shared by every instance, or by default
    /// memory for this one. Server JavaScript reaches it as
    /// `@jaldis/spark/kv`, and invalidations travel through it.
    pub fn kv(mut self, kv: Kv) -> Self {
        self.kv = Some(kv);
        self
    }

    /// How `fetch` caches responses it is allowed to keep.
    pub fn fetch_cache(mut self, settings: FetchCacheSettings) -> Self {
        self.fetch_cache = settings;
        self
    }

    /// The application's `spark.config.ts`, as the build wrote it. Its
    /// converters join those registered with [`Self::converter`].
    pub fn config(mut self, config: AppConfig) -> Self {
        self.config = config;
        self
    }

    /// The application's `route.rs` handlers, as `spark::include_native!()`
    /// provides them. They take their place in the route tree beside the
    /// JavaScript routes and are answered without entering V8.
    pub fn native(mut self, native: Native) -> Self {
        self.native = native;
        self
    }

    /// Application state for native handlers, read with
    /// `RouteContext::state::<T>()`. One value per type.
    pub fn state<T: Send + Sync + 'static>(mut self, value: T) -> Self {
        self.state.insert(TypeId::of::<T>(), Arc::new(value));
        self
    }

    /// Make a converter available to route patterns as `[name:<converter>]`.
    pub fn converter(mut self, name: impl Into<String>, converter: Converter) -> Self {
        self.converters.insert(name, converter);
        self
    }

    /// Rust commands that server JavaScript imports from `spark:plugin/<name>`.
    pub fn plugin(mut self, plugin: Plugin) -> Self {
        self.plugins.push(plugin);
        self
    }

    /// Write TypeScript declarations for the plugins' modules to `path` at
    /// startup, so editors and `tsc` know the commands' signatures.
    /// The converters routes may use: built-in, registered in Rust, and
    /// configured in `spark.config.ts`.
    fn all_converters(&self) -> Result<Converters, ServeError> {
        let mut converters = self.converters.clone();
        for (name, converter) in self.config.converters() {
            if converters.get(name).is_some() {
                return Err(ServeError::ConverterTwice(name.to_owned()));
            }
            converters.insert(name, converter);
        }
        Ok(converters)
    }

    /// The route tree the server would build from `bundle_files` (the
    /// bundle's route files) and the native files compiled in, checked as at
    /// startup.
    pub fn route_tree(&self, bundle_files: &[String]) -> Result<Manifest, ServeError> {
        self.config.validate()?;
        let converters = self.all_converters()?;
        let files = bundle_files
            .iter()
            .map(String::as_str)
            .chain(self.native.paths());
        Ok(discover(files, &converters, &self.config.hosts)?)
    }

    /// TypeScript declarations for the modules server JavaScript may import
    /// from Rust: `spark:plugin/*` for the registered plugins and
    /// `spark:native/*` for the application's command files.
    pub fn typescript_declarations(&self) -> Result<String, PluginError> {
        let plugins = self
            .plugins
            .iter()
            .chain(self.native.plugins())
            .cloned()
            .collect::<Vec<_>>();
        Ok(Plugins::new(plugins)?.typescript_declarations())
    }

    pub fn write_declarations(mut self, path: impl Into<PathBuf>) -> Self {
        self.declarations = Some(path.into());
        self
    }

    /// The directory of prerendered `500.html` and `503.html`, sent when the
    /// application cannot answer a request itself.
    pub fn error_pages(mut self, directory: impl Into<PathBuf>) -> Self {
        self.error_pages = Some(directory.into());
        self
    }

    /// The backend that resizes images for `/_spark/image`; by default
    /// [`RustImages`](crate::images::RustImages).
    pub fn images(mut self, backend: impl ImageBackend) -> Self {
        self.images = Some(Arc::new(backend));
        self
    }

    /// Where resized images are kept between requests and restarts.
    pub fn image_cache(mut self, directory: impl Into<PathBuf>) -> Self {
        self.image_cache = Some(directory.into());
        self
    }

    /// Take local images from this origin, such as the Vite dev server,
    /// instead of the client assets.
    pub fn image_origin(mut self, origin: impl Into<String>) -> Self {
        self.image_origin = Some(origin.into());
        self
    }

    /// The pages `spark build` prerendered, served without JavaScript.
    pub fn prerendered(mut self, directory: impl Into<PathBuf>) -> Self {
        self.prerendered = Some(directory.into());
        self
    }

    /// Warn when one poll of a native route handler or middleware takes
    /// longer than `threshold`, holding the worker thread every other
    /// request scheduled on it waits for. `spark dev` warns from 100 ms.
    pub fn warn_blocking(mut self, threshold: std::time::Duration) -> Self {
        self.blocking = Some(threshold);
        self
    }

    /// Serve `spark build` while it prerenders: every request is marked as
    /// one, and the application lists the pages to prerender.
    pub fn prerendering(mut self, prerendering: bool) -> Self {
        self.prerendering = prerendering;
        self
    }

    /// How many V8 isolates render in parallel. Defaults to one per CPU.
    pub fn isolates(mut self, isolates: usize) -> Self {
        self.isolates = Some(isolates);
        self
    }

    /// Start the isolates, bind the sockets and begin serving.
    pub async fn start(self) -> Result<SparkServer, ServeError> {
        if let Some(path) = &self.declarations {
            write_declarations(path, &self.typescript_declarations()?).await?;
        }
        self.config.validate()?;
        let converters = self.all_converters()?;
        let (bundle_root, entry) = self.bundle.ok_or(ServeError::NoBundle)?;
        let assets = self
            .client_assets
            .map(|root| {
                StaticAssets::new(&root).map_err(|source| ServeError::ClientAssets {
                    path: root.display().to_string(),
                    source,
                })
            })
            .transpose()?;
        let local_images = match (self.image_origin, &assets) {
            (Some(origin), _) => Some(LocalSource::Origin(origin.trim_end_matches('/').to_owned())),
            (None, Some(assets)) => Some(LocalSource::Files(assets.clone())),
            (None, None) => None,
        };
        let image_cache = match self.image_cache {
            Some(directory) if local_images.is_some() && self.config.images.max_cache_bytes > 0 => {
                let opened = DiskCache::open(directory.clone(), self.config.images.max_cache_bytes)
                    .await
                    .map_err(|error| {
                        ServeError::Startup(format!(
                            "the image cache {} could not be opened: {error}",
                            directory.display()
                        ))
                    })?;
                Some(Arc::new(opened))
            }
            _ => None,
        };
        let images = local_images
            .map(|local| {
                let backend = self.images.unwrap_or_else(|| Arc::new(RustImages));
                ImageService::new(
                    backend,
                    &self.config.images,
                    local,
                    &self.config.base_path,
                    image_cache,
                )
                .map(Arc::new)
                .map_err(ServeError::Startup)
            })
            .transpose()?;
        let errors = match &self.error_pages {
            Some(directory) => {
                ErrorPages::load(directory).map_err(|source| ServeError::ErrorPages {
                    path: directory.display().to_string(),
                    source,
                })?
            }
            None => ErrorPages::default(),
        };
        let mut server = self.server;
        server.validate()?;

        let size = self.isolates.unwrap_or_else(|| {
            std::thread::available_parallelism().map_or(1, std::num::NonZeroUsize::get)
        });
        let routes = NativeRoutes::new(self.routes, &converters)?;
        let rules = Rules::new(&self.config, &converters)?;
        let routes_lookup = RouteLookup::default();
        let mut native = self.native;
        let global_native = native.take_global();
        let mut plugins = self.plugins;
        // Native command files see the application's state, as handlers do.
        for plugin in native.take_plugins() {
            let states = self
                .state
                .iter()
                .map(|(type_id, value)| (*type_id, Arc::clone(value)));
            plugins.push(plugin.with_states(states));
        }
        let kv = self.kv.unwrap_or_else(Kv::memory);
        let invalidations = Invalidations::start(kv.clone()).await?;
        let prerendered = match &self.prerendered {
            Some(directory) => Prerendered::load(
                directory,
                Arc::clone(&invalidations),
                // Pages are stored as requests come, even if the build stored none.
                self.config.cache_components,
            )
            .map_err(|error| ServeError::Startup(error.to_string()))?
            .map(Arc::new),
            None => None,
        };
        let fetch_cache = Arc::new(FetchCache::new(
            self.fetch_cache,
            kv.clone(),
            Arc::clone(&invalidations),
        )?);
        plugins.push(framework_plugin(
            &routes_lookup,
            &invalidations,
            &fetch_cache,
        ));
        plugins.push(spark_kv::plugin(kv.clone()));
        let plugins = Plugins::new(plugins)?;
        let mut pool_config = PoolConfig::new(size, bundle_root, entry);
        pool_config.settings.plugins = plugins;
        let mut environment = self.config.exposed_environment();
        // The page payload names the build, for the browser to send back.
        if let Some(build_id) = &self.config.build_id {
            environment.push((BUILD_ID_VARIABLE.to_owned(), build_id.clone()));
        }
        pool_config.settings.environment = environment;
        let pool = tokio::task::spawn_blocking(move || RuntimePool::start(&pool_config))
            .await
            .map_err(|error| ServeError::Startup(error.to_string()))??;
        tracing::info!(isolates = pool.size(), "the runtime pool is ready");

        // Native routes join the tree the bundle describes, so they are
        // matched and ordered exactly like the JavaScript ones.
        let route_files: Option<Vec<&str>> = match pool.route_files() {
            Some(files) => Some(
                files
                    .iter()
                    .map(String::as_str)
                    .chain(native.paths())
                    .collect(),
            ),
            None if !native.is_empty() => Some(native.paths().collect()),
            None => None,
        };
        let resolver = match route_files {
            Some(files) => {
                let manifest = discover(files, &converters, &self.config.hosts)?;
                let resolver = Arc::new(Resolver::new(&manifest)?);
                if routes_lookup.0.set(Arc::clone(&resolver)).is_err() {
                    return Err(ServeError::Startup(
                        "the route tree was built twice".to_owned(),
                    ));
                }
                Some(resolver)
            }
            None => None,
        };
        let middleware_matchers =
            MiddlewareMatchers::new(pool.exports().middleware.as_ref(), &converters)?;

        let tls = server.tls.as_ref().map(TlsMaterial::load).transpose()?;
        let sockets = accept::bind(&server)?;
        let addresses = sockets.local_addresses();
        for address in &addresses {
            tracing::info!(%address, "listening");
        }

        let controller = ShutdownController::new();
        let shutdown = controller.subscribe();
        let drain = DrainCoordinator::new(server.drain_timeout);
        let pool = Arc::new(pool);
        crate::metrics::track_pool(&pool);
        let shared = Shared {
            state: Arc::new(self.state),
            kv: kv.clone(),
            invalidations: Arc::clone(&invalidations),
            routes: resolver.clone(),
            base_path: self.config.base_path.as_str().into(),
            blocking: self.blocking,
        };
        let mut middleware = self.middleware;
        if let Some(global) = global_native {
            // After the builder's middleware: those are the outermost.
            let bound = global
                .bind(&converters, shared.clone())
                .map_err(|error| ServeError::Startup(format!("src/middleware.rs: {error}")))?;
            middleware.push(Arc::new(bound));
        }
        let base_path = self.config.base_path.clone();
        let dispatch = Pipeline::new(
            middleware,
            Application {
                errors,
                assets,
                images,
                prerendered,
                chain: std::sync::OnceLock::new(),
                prerendering: self.prerendering,
                cache_header: self.config.cache_header != Some(false),
                cache_components: self.config.cache_components,
                actions: self.config.actions.clone(),
                build_id: self.config.build_id.clone(),
                routes,
                resolver,
                rules,
                middleware_matchers,
                native,
                shared,
                pool,
            },
            &base_path,
        );
        let serving = tokio::spawn(accept::serve(
            sockets,
            dispatch,
            Arc::new(server),
            tls,
            shutdown,
            drain,
        ));
        Ok(SparkServer {
            addresses,
            controller,
            serving,
        })
    }

    /// Serve until a termination signal arrives, then drain.
    pub async fn serve(self) -> Result<DrainOutcome, ServeError> {
        let server = self.start().await?;
        server
            .controller
            .watch_termination_signals()
            .map_err(ServeError::Signals)?;
        server.wait().await
    }
}

/// A server that is accepting connections.
pub struct SparkServer {
    addresses: Vec<SocketAddr>,
    controller: ShutdownController,
    serving: JoinHandle<Result<DrainOutcome, TransportServeError>>,
}

impl SparkServer {
    /// The TCP addresses the server listens on.
    pub fn addresses(&self) -> &[SocketAddr] {
        &self.addresses
    }

    /// Stop accepting, let requests in flight finish and return how that went.
    pub async fn shutdown(self) -> Result<DrainOutcome, ServeError> {
        self.controller.trigger();
        self.wait().await
    }

    async fn wait(self) -> Result<DrainOutcome, ServeError> {
        self.serving
            .await
            .map_err(|error| ServeError::Startup(error.to_string()))?
            .map_err(ServeError::from)
    }
}

async fn write_declarations(path: &std::path::Path, declarations: &str) -> Result<(), ServeError> {
    let failed = |source| ServeError::Declarations {
        path: path.display().to_string(),
        source,
    };
    if let Some(directory) = path.parent() {
        tokio::fs::create_dir_all(directory).await.map_err(failed)?;
    }
    tokio::fs::write(path, declarations).await.map_err(failed)
}
