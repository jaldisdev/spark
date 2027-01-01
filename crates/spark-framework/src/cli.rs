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

//! The `spark` command, as a library: an application with native code
//! builds its own `spark` binary around [`run`], adding what it compiled in.

#![allow(clippy::print_stdout, clippy::print_stderr)]

use std::path::PathBuf;
use std::process::ExitCode;

use crate::config::AppConfig;
use crate::{Spark, SparkBuilder};
use spark_kv::Kv;
use spark_transport::config::{
    BindAddress, HttpVersion, LogLevel, LoggingConfig, ServerConfig, TlsSettings,
};
use spark_transport::lifecycle::init_tracing;
use spark_transport::observability::ExporterConfig;

/// Set by the npm `spark dev` to the Vite dev server's address.
const DEV_ORIGIN_VARIABLE: &str = "SPARK_DEV_ORIGIN";

/// How long a poll of native code may take in development before it is
/// reported as blocking: generous, as development builds are unoptimised.
const DEVELOPMENT_BLOCKING_THRESHOLD: std::time::Duration = std::time::Duration::from_millis(100);

const USAGE: &str = "\
Usage: spark start [options]
       spark dev [options]
       spark routes [--directory <release>] [--check | --json]
       spark prerender --directory <release>
       spark rules
       spark revalidate [--tag <tag>]... [--path <path>]... [--layout <path>]...
                        [--build <directory>] [--kv <url>]
       spark types [--out <file>]

spark start serves an application's production build. spark dev serves the
development build from .build/dev, whose modules the Vite dev server provides;
the npm `spark dev` runs it behind Vite.

Options:
  --build <directory>    Spark's build directory, whose production/ is served
                         (default: .build)
  --host <host>          The address to listen on (default: localhost)
  --port <port>          The port to listen on (default: 3000)
  --isolates <count>     V8 isolates rendering in parallel (default: one per CPU)
  --tls <cert> <key>     Terminate TLS and offer HTTP/3 as well
  --kv <url>             The Redis server the instances share (default:
                         $SPARK_KV_URL, else memory for this instance only)
  --metrics <host:port>  Serve Prometheus metrics there (default: off)

--host, --port and --isolates default to the server settings in
spark.config.ts when it has them.

spark rules applies spark.config's headers, redirects and rewrites to one
request, read as JSON from standard input, and writes the outcome as JSON.
@jaldis/spark/testing uses it.

spark prerender renders the pages of a release that export `prerender = true`
into its prerendered/ directory; spark build runs it.

spark revalidate marks cached data and prerendered pages as stale on every
server sharing the key-value store, as revalidateTag() and revalidatePath() do
from inside the application: --tag for data fetched with that tag, --path for
the page at a path, --layout for everything at and below it. It reads the key
prefix from the build and needs the shared store (--kv or $SPARK_KV_URL):
servers without one keep their cache where no other process reaches it.

spark routes lists the routes of the production build in the order they
are matched, JavaScript and Rust alike; with --check it only validates them.

spark types writes TypeScript declarations for the modules this binary's Rust
code provides to server JavaScript (default: .build/types/native.d.ts).
";

#[derive(Debug)]
struct StartOptions {
    /// `spark dev`: serve the development build, whose modules come from the
    /// Vite dev server, instead of the production one.
    development: bool,
    build: PathBuf,
    host: Option<String>,
    port: Option<u16>,
    isolates: Option<usize>,
    tls: Option<(PathBuf, PathBuf)>,
    kv: Option<String>,
    /// Where to serve Prometheus metrics, as `host:port`.
    metrics: Option<(String, u16)>,
}

/// Run the `spark` command with the arguments the process was started with.
/// `configure` adds what the application brings in Rust, such as
/// `builder.native(native())`, before the server starts.
pub fn run(configure: impl FnOnce(SparkBuilder) -> SparkBuilder) -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let options = match arguments.split_first() {
        Some((command, rest)) if command == "routes" => {
            return match routes(rest, configure(Spark::builder())) {
                Ok(()) => ExitCode::SUCCESS,
                Err(message) => {
                    eprintln!("{message}");
                    ExitCode::FAILURE
                }
            };
        }
        Some((command, rest)) if command == "types" => {
            return match write_types(rest, configure(Spark::builder())) {
                Ok(()) => ExitCode::SUCCESS,
                Err(message) => {
                    eprintln!("{message}");
                    ExitCode::FAILURE
                }
            };
        }
        Some((command, rest)) if command == "prerender" => {
            return match prerender(rest, configure) {
                Ok(()) => ExitCode::SUCCESS,
                Err(message) => {
                    eprintln!("{message}");
                    ExitCode::FAILURE
                }
            };
        }
        Some((command, rest)) if command == "revalidate" => {
            return match revalidate(rest) {
                Ok(message) => {
                    println!("{message}");
                    ExitCode::SUCCESS
                }
                Err(message) => {
                    eprintln!("{message}");
                    ExitCode::FAILURE
                }
            };
        }
        Some((command, _)) if command == "rules" => {
            return match rules::run() {
                Ok(()) => ExitCode::SUCCESS,
                Err(message) => {
                    eprintln!("{message}");
                    ExitCode::FAILURE
                }
            };
        }
        Some((command, rest)) if command == "start" || command == "dev" => {
            match parse_start(rest, command == "dev") {
                Ok(options) => options,
                Err(message) => {
                    eprintln!("{message}\n\n{USAGE}");
                    return ExitCode::FAILURE;
                }
            }
        }
        Some((flag, _)) if flag == "--help" || flag == "-h" => {
            print!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        _ => {
            eprint!("{USAGE}");
            return ExitCode::FAILURE;
        }
    };
    match start(options, configure) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

/// Print the route tree of a build in the order routes are matched, or with
/// `--check` only report whether it is valid.
fn routes(arguments: &[String], builder: SparkBuilder) -> Result<(), String> {
    let mut directory = PathBuf::from(".build/production");
    let mut check = false;
    let mut json = false;
    let mut remaining = arguments.iter();
    while let Some(flag) = remaining.next() {
        match flag.as_str() {
            "--check" => check = true,
            "--json" => json = true,
            "--directory" => {
                directory = PathBuf::from(
                    remaining
                        .next()
                        .ok_or("--directory needs a release directory")?,
                );
            }
            other => {
                return Err(format!(
                    "unknown option {other}\nusage: spark routes [--directory <release>] [--check | --json]"
                ));
            }
        }
    }
    let config =
        AppConfig::load(&directory.join("config.json")).map_err(|error| error.to_string())?;
    let listing = directory.join("routes.json");
    let files: Vec<String> = serde_json::from_str(
        &std::fs::read_to_string(&listing)
            .map_err(|error| format!("reading {}: {error}", listing.display()))?,
    )
    .map_err(|error| format!("{}: {error}", listing.display()))?;
    let tree = builder
        .config(config)
        .route_tree(&files)
        .map_err(|error| error.to_string())?;
    if json {
        let listed =
            serde_json::to_string(&route_entries(&tree)).map_err(|error| error.to_string())?;
        println!("{listed}");
    } else if !check {
        print!("{}", route_table(&tree));
    }
    Ok(())
}

/// A route of the tree as `spark routes` lists it.
#[derive(serde::Serialize)]
struct RouteEntry {
    /// `*` for every host, the hosts of a tree, or the tree the middleware assigns.
    host: String,
    url: String,
    /// `page`, `route`, `middleware`, or `intercepting` for a page that
    /// stands in for the URL's own on client navigations.
    kind: &'static str,
    file: String,
    rust: bool,
}

/// The routes of `tree`, most specific first at every level.
fn route_entries(tree: &spark_router::manifest::Manifest) -> Vec<RouteEntry> {
    use spark_router::manifest::{FileKind, RouteNode, Segment};

    fn walk(
        node: &RouteNode,
        url: &str,
        host: &str,
        intercepting: bool,
        entries: &mut Vec<RouteEntry>,
    ) {
        let name = node.directory.rsplit('/').next().unwrap_or("");
        // An intercepting route's own segment is its name without the marker.
        let name = if intercepting {
            name.trim_start_matches(['(', '.', ')'])
        } else {
            name
        };
        let url = match &node.segment {
            Segment::Root | Segment::Group { .. } | Segment::Slot { .. } => url.to_owned(),
            Segment::Static { .. } | Segment::Dynamic { .. } | Segment::CatchAll { .. } => {
                format!("{url}/{name}")
            }
        };
        let shown = if url.is_empty() {
            "/".to_owned()
        } else {
            url.clone()
        };
        for (kind, label) in [
            (FileKind::Page, "page"),
            (FileKind::Route, "route"),
            (FileKind::Middleware, "middleware"),
        ] {
            if let Some(file) = node.file(kind) {
                entries.push(RouteEntry {
                    host: host.to_owned(),
                    url: shown.clone(),
                    kind: if intercepting && kind == FileKind::Page {
                        "intercepting"
                    } else {
                        label
                    },
                    file: file.to_owned(),
                    rust: file.ends_with(".rs"),
                });
            }
        }
        for child in &node.children {
            walk(child, &url, host, intercepting, entries);
        }
        for slot in node.slots.values() {
            walk(slot, &url, host, intercepting, entries);
        }
        let segments: Vec<&str> = url.split('/').filter(|part| !part.is_empty()).collect();
        for interceptor in &node.interceptors {
            let Some(length) = interceptor.base.length(segments.len()) else {
                continue;
            };
            let base: String = segments
                .iter()
                .take(length)
                .map(|segment| format!("/{segment}"))
                .collect();
            walk(&interceptor.node, &base, host, true, entries);
        }
    }

    let mut entries = Vec::new();
    for tree in &tree.trees {
        let host = if !tree.hosts.is_empty() {
            tree.hosts.join(",")
        } else if tree.name.is_empty() || tree.name == spark_router::manifest::DEFAULT_TREE {
            "*".to_owned()
        } else {
            format!("({}, by middleware)", tree.name)
        };
        walk(&tree.root, "", &host, false, &mut entries);
    }
    entries
}

/// The routes of `tree`, one per line, most specific first at every level.
fn route_table(tree: &spark_router::manifest::Manifest) -> String {
    let mut lines = vec![[
        "HOST".to_owned(),
        "URL".to_owned(),
        "ANSWERED BY".to_owned(),
        "FILE".to_owned(),
    ]];
    for entry in route_entries(tree) {
        let kind = if entry.rust {
            format!("{} (rust)", entry.kind)
        } else {
            entry.kind.to_owned()
        };
        lines.push([entry.host, entry.url, kind, entry.file]);
    }
    let widths: Vec<usize> = (0..3)
        .map(|column| {
            lines
                .iter()
                .map(|line| line.get(column).map_or(0, String::len))
                .max()
                .unwrap_or(0)
        })
        .collect();
    let mut table = String::new();
    for [host, url, kind, file] in &lines {
        let pad = |text: &str, column: usize| {
            let width = widths.get(column).copied().unwrap_or(0);
            format!("{text:<width$}")
        };
        table.push_str(&format!(
            "{}  {}  {}  {file}\n",
            pad(host, 0),
            pad(url, 1),
            pad(kind, 2)
        ));
    }
    table
}

/// Invalidate tags and paths for every server sharing the key-value store.
fn revalidate(arguments: &[String]) -> Result<String, String> {
    let usage = "usage: spark revalidate [--tag <tag>]... [--path <path>]... [--layout <path>]... [--build <directory>] [--kv <url>]";
    let mut tags = Vec::new();
    let mut build = PathBuf::from(".build");
    let mut kv_url = None;
    let mut remaining = arguments.iter();
    while let Some(flag) = remaining.next() {
        let mut value = || {
            remaining
                .next()
                .cloned()
                .ok_or_else(|| format!("{flag} needs a value\n{usage}"))
        };
        match flag.as_str() {
            "--tag" => tags.push(value()?),
            "--path" => tags.push(crate::cache::revalidated_path_tag(&value()?, false)),
            "--layout" => tags.push(crate::cache::revalidated_path_tag(&value()?, true)),
            "--build" => build = PathBuf::from(value()?),
            "--kv" => kv_url = Some(value()?),
            other => return Err(format!("unknown option {other}\n{usage}")),
        }
    }
    if tags.is_empty() {
        return Err(format!(
            "name at least one --tag, --path or --layout\n{usage}"
        ));
    }
    let Some(url) = kv_url.or_else(|| std::env::var("SPARK_KV_URL").ok()) else {
        return Err(
            "spark revalidate reaches the servers through their shared key-value store: pass --kv or set SPARK_KV_URL. Servers without one keep their cache in their own memory, which only they can invalidate".to_owned(),
        );
    };
    let release = build.join("production");
    let config = AppConfig::load(&release.join("config.json"))
        .map_err(|error| format!("{error}\n(is {} a Spark build?)", build.display()))?;
    let executor = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?;
    executor.block_on(async {
        let kv = Kv::connect(&url).await.map_err(|error| error.to_string())?;
        let kv = match &config.kv.prefix {
            Some(prefix) => kv.with_prefix(prefix),
            None => kv,
        };
        crate::cache::announce(&kv, &tags)
            .await
            .map_err(|error| format!("the invalidation could not be stored: {error}"))
    })?;
    Ok(format!("revalidated {}", tags.join(", ")))
}

/// Write the declarations of the modules Rust provides to JavaScript.
fn write_types(arguments: &[String], builder: SparkBuilder) -> Result<(), String> {
    let path = match arguments {
        [] => PathBuf::from(".build/types/native.d.ts"),
        [flag, path] if flag == "--out" => PathBuf::from(path),
        _ => return Err(format!("usage: spark types [--out <file>]\n\n{USAGE}")),
    };
    let declarations = builder
        .typescript_declarations()
        .map_err(|error| error.to_string())?;
    if let Some(directory) = path.parent() {
        std::fs::create_dir_all(directory)
            .map_err(|error| format!("creating {}: {error}", directory.display()))?;
    }
    std::fs::write(&path, declarations)
        .map_err(|error| format!("writing {}: {error}", path.display()))
}

fn parse_start(arguments: &[String], development: bool) -> Result<StartOptions, String> {
    let mut options = StartOptions {
        development,
        build: PathBuf::from(".build"),
        host: None,
        port: None,
        isolates: None,
        tls: None,
        kv: None,
        metrics: None,
    };
    let mut remaining = arguments.iter();
    while let Some(flag) = remaining.next() {
        let mut value = |name: &str| {
            remaining
                .next()
                .cloned()
                .ok_or_else(|| format!("{name} needs a value"))
        };
        match flag.as_str() {
            "--build" => options.build = PathBuf::from(value("--build")?),
            "--host" => options.host = Some(value("--host")?),
            "--port" => {
                options.port = Some(
                    value("--port")?
                        .parse()
                        .map_err(|error| format!("--port: {error}"))?,
                );
            }
            "--isolates" => {
                options.isolates = Some(
                    value("--isolates")?
                        .parse()
                        .map_err(|error| format!("--isolates: {error}"))?,
                );
            }
            "--kv" => options.kv = Some(value("--kv")?),
            "--metrics" => {
                let address = value("--metrics")?;
                let (host, port) = address
                    .rsplit_once(':')
                    .ok_or_else(|| format!("--metrics takes host:port, not {address:?}"))?;
                let port = port
                    .parse()
                    .map_err(|error| format!("--metrics: {error}"))?;
                options.metrics = Some((host.trim_matches(['[', ']']).to_owned(), port));
            }
            "--tls" => {
                let certificate = value("--tls")?;
                let key = value("--tls")?;
                options.tls = Some((PathBuf::from(certificate), PathBuf::from(key)));
            }
            other => return Err(format!("unknown option {other}")),
        }
    }
    Ok(options)
}

fn start(
    options: StartOptions,
    configure: impl FnOnce(SparkBuilder) -> SparkBuilder,
) -> Result<(), String> {
    let directory = options.build.join(if options.development {
        "dev"
    } else {
        "production"
    });
    // `production` links to the current release. Resolving it once keeps this
    // server on the release it started with: files it serves later, and
    // isolates it replaces, come from that release whatever is built next.
    let directory = if options.development {
        directory
    } else {
        directory.canonicalize().map_err(|error| {
            format!(
                "{}: {error}\n(run `spark build` first)",
                directory.display()
            )
        })?
    };
    let config = AppConfig::load(&directory.join("config.json"))
        .map_err(|error| format!("{error}\n(is {} a Spark build?)", directory.display()))?;
    let host = options
        .host
        .or_else(|| config.server.host.clone())
        .unwrap_or_else(|| "localhost".to_owned());
    let port = options.port.or(config.server.port).unwrap_or(3000);
    let isolates = options.isolates.or(config.server.isolates);
    let tls = options
        .tls
        .map(|(certificate, key)| TlsSettings::new(certificate, key));
    let server = ServerConfig {
        bind: BindAddress::tcp(host, port),
        http: if tls.is_some() {
            HttpVersion::Http3
        } else {
            HttpVersion::Http2
        },
        tls,
        server_header: if config.server_header == Some(false) {
            None
        } else {
            ServerConfig::default().server_header
        },
        observability: match options.metrics {
            Some((host, port)) => ExporterConfig {
                enabled: true,
                host,
                port,
            },
            None => ExporterConfig::default(),
        },
        // Only what needs attention; `RUST_LOG` shows more.
        logging: LoggingConfig {
            level: LogLevel::Warning,
            ..LoggingConfig::default()
        },
        ..ServerConfig::default()
    };
    init_tracing(&server.logging).map_err(|error| error.to_string())?;

    let executor = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?;
    let kv_url = options.kv.or_else(|| std::env::var("SPARK_KV_URL").ok());
    let kv = match kv_url {
        Some(url) => {
            let kv = executor
                .block_on(Kv::connect(&url))
                .map_err(|error| error.to_string())?;
            tracing::info!("using the shared key-value store");
            kv
        }
        None => {
            tracing::info!(
                "no key-value store configured; keeping data in memory for this instance"
            );
            Kv::memory()
        }
    };
    let kv = match &config.kv.prefix {
        Some(prefix) => kv.with_prefix(prefix),
        None => kv,
    };
    let mut fetch_cache = config.fetch_cache.settings();
    let mut builder = Spark::builder().server(server).kv(kv);
    if options.development {
        // Code changes all the time in development; cached data would hide
        // what the code now does.
        fetch_cache.enabled = false;
        builder = builder
            .bundle(&directory, directory.join("runner.js"))
            .warn_blocking(DEVELOPMENT_BLOCKING_THRESHOLD)
            .isolates(isolates.unwrap_or(1));
        // The application's files are the dev server's to serve, images too.
        // Vite serves them under the base path, as the browser asks for them.
        if let Ok(origin) = std::env::var(DEV_ORIGIN_VARIABLE) {
            let origin = format!("{}{}", origin.trim_end_matches('/'), config.base_path);
            builder = builder.image_origin(origin);
        }
    } else {
        builder = builder
            .bundle(&directory, directory.join("rsc/index.js"))
            .client_assets(directory.join("client"))
            .error_pages(directory.join("errors"))
            .prerendered(directory.join(crate::prerendered::DIRECTORY))
            // Beside the releases, so a new release keeps what is resized.
            .image_cache(options.build.join("cache").join("images"));
        if let Some(isolates) = isolates {
            builder = builder.isolates(isolates);
        }
    }
    let builder = builder.fetch_cache(fetch_cache).config(config);
    let builder = configure(builder);

    executor
        .block_on(builder.serve())
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// `spark prerender --directory <release>`: serve the release on a private
/// port and render its prerendered pages into it.
fn prerender(
    arguments: &[String],
    configure: impl FnOnce(SparkBuilder) -> SparkBuilder,
) -> Result<(), String> {
    let directory = match arguments {
        [flag, value] if flag == "--directory" => PathBuf::from(value),
        _ => {
            return Err(format!(
                "spark prerender needs --directory <release>\n\n{USAGE}"
            ));
        }
    };
    let config = AppConfig::load(&directory.join("config.json"))
        .map_err(|error| format!("{error}\n(is {} a Spark release?)", directory.display()))?;
    let server = ServerConfig {
        bind: BindAddress::tcp("127.0.0.1", 0),
        http: HttpVersion::Http1,
        ..ServerConfig::default()
    };
    init_tracing(&server.logging).map_err(|error| error.to_string())?;
    let base_path = config.base_path.clone();
    let builder = Spark::builder()
        .server(server)
        .kv(Kv::memory())
        .bundle(&directory, directory.join("rsc/index.js"))
        .client_assets(directory.join("client"))
        .config(config)
        .isolates(1)
        .prerendering(true);
    let builder = configure(builder);
    let executor = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?;
    let pages = executor.block_on(async move {
        let server = builder.start().await.map_err(|error| error.to_string())?;
        let address = server
            .addresses()
            .first()
            .map(ToString::to_string)
            .ok_or("the prerendering server has no address")?;
        let pages = crate::prerendered::render_all(
            &format!("http://{address}"),
            &base_path,
            &directory.join(crate::prerendered::DIRECTORY),
        )
        .await
        .map_err(|error| error.to_string());
        server.shutdown().await.map_err(|error| error.to_string())?;
        pages
    })?;
    if !pages.is_empty() {
        println!("spark: prerendered {}", pages.join(", "));
    }
    Ok(())
}

mod rules {
    use std::io::{Read, Write};

    use crate::config::AppConfig;
    use crate::rules::{Facts, Rules};
    use serde::Deserialize;
    use spark_router::Converters;
    use spark_router::manifest::discover;
    use spark_router::resolve::Resolver;

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Input {
        config: AppConfig,
        request: TestRequest,
        /// The application's route files, as a routes directory lays them
        /// out. Without them, no route is taken to answer.
        routes: Option<Vec<String>>,
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct TestRequest {
        url: String,
        #[serde(default)]
        headers: Vec<(String, String)>,
    }

    pub(super) fn run() -> Result<(), String> {
        let mut text = String::new();
        std::io::stdin()
            .read_to_string(&mut text)
            .map_err(|error| format!("reading standard input: {error}"))?;
        let input: Input = serde_json::from_str(&text)
            .map_err(|error| format!("the input is invalid: {error}"))?;
        input.config.validate().map_err(|error| error.to_string())?;

        let mut converters = Converters::default();
        for (name, converter) in input.config.converters() {
            converters.insert(name, converter);
        }
        let rules = Rules::new(&input.config, &converters).map_err(|error| error.to_string())?;
        let resolver = match &input.routes {
            Some(files) => {
                let manifest = discover(
                    files.iter().map(String::as_str),
                    &converters,
                    &input.config.hosts,
                )
                .map_err(|error| error.to_string())?;
                Some(Resolver::new(&manifest).map_err(|error| error.to_string())?)
            }
            None => None,
        };

        let uri: http::Uri = input
            .request
            .url
            .parse()
            .map_err(|error| format!("request.url: {error}"))?;
        let mut request = http::Request::builder().uri(uri);
        for (name, value) in &input.request.headers {
            request = request.header(name, value);
        }
        let request = request
            .body(())
            .map_err(|error| format!("request.headers: {error}"))?;
        let facts = Facts::of(&request);
        let outcome = rules.evaluate(&facts, |path| {
            resolver
                .as_ref()
                .and_then(|resolver| resolver.resolve_for(path, facts.host.as_deref()))
                .map(|plan| plan.exact)
        });

        let headers: Vec<(String, String)> = outcome
            .headers
            .iter()
            .filter_map(|(name, value)| {
                Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned()))
            })
            .collect();
        let output = serde_json::json!({
            "status": outcome.redirect.as_ref().map_or(200, |redirect| redirect.status.as_u16()),
            "headers": headers,
            "location": outcome.redirect.map(|redirect| redirect.location),
            "rewrite": outcome.rewrite,
        });
        let mut stdout = std::io::stdout().lock();
        writeln!(stdout, "{output}").map_err(|error| format!("writing the outcome: {error}"))
    }
}
