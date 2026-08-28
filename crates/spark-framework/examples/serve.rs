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

//! Serve a built server bundle.
//!
//! Run: `cargo run --example serve -- <bundle directory> <entry file> [port] [certificate key]`
//!
//! Without a certificate the server speaks HTTP/1.1 and cleartext HTTP/2. With
//! one it also terminates TLS and offers HTTP/3 over QUIC on the same port.

#![allow(clippy::print_stderr)]

use std::process::ExitCode;

use spark::Spark;
use spark::transport::config::{BindAddress, HttpVersion, ServerConfig, TlsSettings};
use spark::transport::lifecycle::init_tracing;

fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let [root, entry, rest @ ..] = arguments.as_slice() else {
        eprintln!("usage: serve <bundle directory> <entry file> [port] [certificate key]");
        return ExitCode::FAILURE;
    };
    let port = match rest.first().map(|port| port.parse::<u16>()) {
        None => 8000,
        Some(Ok(port)) => port,
        Some(Err(error)) => {
            eprintln!("the port is not a number: {error}");
            return ExitCode::FAILURE;
        }
    };
    let tls = match rest.get(1..3) {
        Some([certificate, key]) => Some(TlsSettings::new(certificate, key)),
        _ => None,
    };
    let server = ServerConfig {
        bind: BindAddress::tcp("localhost", port),
        http: if tls.is_some() {
            HttpVersion::Http3
        } else {
            HttpVersion::Http2
        },
        tls,
        ..ServerConfig::default()
    };
    if let Err(error) = init_tracing(&server.logging) {
        eprintln!("{error}");
        return ExitCode::FAILURE;
    }

    let executor = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(executor) => executor,
        Err(error) => {
            eprintln!("{error}");
            return ExitCode::FAILURE;
        }
    };
    let served = executor.block_on(Spark::builder().server(server).bundle(root, entry).serve());
    match served {
        Ok(_) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
