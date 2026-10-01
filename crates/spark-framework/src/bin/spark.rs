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

//! The `spark` command.

#![allow(clippy::print_stdout, clippy::print_stderr)]

use std::path::PathBuf;
use std::process::ExitCode;

use spark::Spark;
use spark::config::AppConfig;
use spark::transport::config::{BindAddress, HttpVersion, ServerConfig, TlsSettings};
use spark::transport::lifecycle::init_tracing;

const USAGE: &str = "\
Usage: spark start [options]

Serve an application's production build.

Options:
  --build <directory>    Spark's build directory, whose production/ is served
                         (default: .build)
  --host <host>          The address to listen on (default: localhost)
  --port <port>          The port to listen on (default: 3000)
  --isolates <count>     V8 isolates rendering in parallel (default: one per CPU)

--host, --port and --isolates default to the server settings in
spark.config.ts when it has them.
  --tls <cert> <key>     Terminate TLS and offer HTTP/3 as well
";

#[derive(Debug)]
struct StartOptions {
    build: PathBuf,
    host: Option<String>,
    port: Option<u16>,
    isolates: Option<usize>,
    tls: Option<(PathBuf, PathBuf)>,
}

fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let options = match arguments.split_first() {
        Some((command, rest)) if command == "start" => match parse_start(rest) {
            Ok(options) => options,
            Err(message) => {
                eprintln!("{message}\n\n{USAGE}");
                return ExitCode::FAILURE;
            }
        },
        Some((flag, _)) if flag == "--help" || flag == "-h" => {
            print!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        _ => {
            eprint!("{USAGE}");
            return ExitCode::FAILURE;
        }
    };
    match start(options) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

fn parse_start(arguments: &[String]) -> Result<StartOptions, String> {
    let mut options = StartOptions {
        build: PathBuf::from(".build"),
        host: None,
        port: None,
        isolates: None,
        tls: None,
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

fn start(options: StartOptions) -> Result<(), String> {
    let production = options.build.join("production");
    let config = AppConfig::load(&production.join("config.json"))
        .map_err(|error| format!("{error}\n(is {} a Spark build?)", production.display()))?;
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
        ..ServerConfig::default()
    };
    init_tracing(&server.logging).map_err(|error| error.to_string())?;

    let mut builder = Spark::builder()
        .server(server)
        .config(config)
        .bundle(&production, production.join("rsc/index.js"))
        .client_assets(production.join("client"))
        .error_pages(production.join("errors"));
    if let Some(isolates) = isolates {
        builder = builder.isolates(isolates);
    }

    let executor = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?;
    executor
        .block_on(builder.serve())
        .map(|_| ())
        .map_err(|error| error.to_string())
}
