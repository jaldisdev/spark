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

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use tokio::task::JoinHandle;

use spark_runtime::command::{Plugin, PluginError, Plugins};
use spark_runtime::{PoolConfig, PoolError, RuntimePool};
use spark_transport::config::{ConfigError, ServerConfig};
use spark_transport::lifecycle::drain::{DrainCoordinator, DrainOutcome};
use spark_transport::lifecycle::signals::ShutdownController;
use spark_transport::transport::accept::{self, BindError, ServeError as TransportServeError};
use spark_transport::transport::tls::{TlsError, TlsMaterial};

use crate::assets::StaticAssets;
use crate::config::{AppConfig, AppConfigError};
use crate::dispatch::{ErrorPages, Pipeline};
use crate::middleware::Middleware;
use crate::routes::{NativeRoutes, RegisteredRoute, RouteHandler, RouteRegistrationError};
use crate::rules::{RuleError, Rules};
use http::Method;
use spark_router::manifest::{ManifestError, discover};
use spark_router::resolve::{Resolver, ResolverError};
use spark_router::{Converter, Converters};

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

    /// The application's `spark.config.ts`, as the build wrote it. Its
    /// converters join those registered with [`Self::converter`].
    pub fn config(mut self, config: AppConfig) -> Self {
        self.config = config;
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

    /// How many V8 isolates render in parallel. Defaults to one per CPU.
    pub fn isolates(mut self, isolates: usize) -> Self {
        self.isolates = Some(isolates);
        self
    }

    /// Start the isolates, bind the sockets and begin serving.
    pub async fn start(self) -> Result<SparkServer, ServeError> {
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
        self.config.validate()?;
        let mut converters = self.converters;
        for (name, converter) in self.config.converters() {
            if converters.get(name).is_some() {
                return Err(ServeError::ConverterTwice(name.to_owned()));
            }
            converters.insert(name, converter);
        }
        let routes = NativeRoutes::new(self.routes, &converters)?;
        let rules = Rules::new(&self.config, &converters)?;
        let plugins = Plugins::new(self.plugins)?;
        if let Some(path) = &self.declarations {
            write_declarations(path, &plugins).await?;
        }
        let mut pool_config = PoolConfig::new(size, bundle_root, entry);
        pool_config.settings.plugins = plugins;
        let pool = tokio::task::spawn_blocking(move || RuntimePool::start(&pool_config))
            .await
            .map_err(|error| ServeError::Startup(error.to_string()))??;
        tracing::info!(isolates = pool.size(), "the runtime pool is ready");

        let resolver = match pool.route_files() {
            Some(files) => {
                let manifest = discover(files.iter().map(String::as_str), &converters)?;
                Some(Resolver::new(&manifest)?)
            }
            None => None,
        };

        let tls = server.tls.as_ref().map(TlsMaterial::load).transpose()?;
        let sockets = accept::bind(&server)?;
        let addresses = sockets.local_addresses();
        for address in &addresses {
            tracing::info!(%address, "listening");
        }

        let controller = ShutdownController::new();
        let shutdown = controller.subscribe();
        let drain = DrainCoordinator::new(server.drain_timeout);
        let dispatch = Pipeline::new(
            self.middleware,
            assets,
            routes,
            resolver,
            rules,
            errors,
            Arc::new(pool),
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

async fn write_declarations(path: &std::path::Path, plugins: &Plugins) -> Result<(), ServeError> {
    let failed = |source| ServeError::Declarations {
        path: path.display().to_string(),
        source,
    };
    if let Some(directory) = path.parent() {
        tokio::fs::create_dir_all(directory).await.map_err(failed)?;
    }
    tokio::fs::write(path, plugins.typescript_declarations())
        .await
        .map_err(failed)
}
