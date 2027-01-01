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

//! Spark's transport with no renderer behind it, as a floor to measure against.
//!
//! Everything the server does for a request happens here — accept, parse,
//! route-free dispatch, write — except rendering. Comparing this against the
//! same request served by an application says what rendering costs, which is
//! otherwise guesswork.
//!
//! Run: `cargo run --release --example floor -- 8300`

// Harness code outside `#[test]` functions, where failing loudly is the point.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::print_stdout,
    clippy::print_stderr
)]

use std::sync::Arc;

use http::StatusCode;
use spark_transport::config::{BindAddress, HttpVersion, ServerConfig};
use spark_transport::lifecycle::drain::DrainCoordinator;
use spark_transport::lifecycle::signals::ShutdownController;
use spark_transport::transport::accept::{BoundSockets, serve};
use spark_transport::transport::{Dispatch, HttpRequest, HttpResponse};

#[derive(Clone)]
struct Fixed {
    body: bytes::Bytes,
}

impl Dispatch for Fixed {
    async fn handle_http(&self, _request: HttpRequest) -> HttpResponse {
        HttpResponse::bytes(StatusCode::OK, self.body.clone())
            .with_header("content-type", "text/plain; charset=utf-8")
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let port: u16 = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "8300".to_owned())
        .parse()?;

    let listener = std::net::TcpListener::bind(("127.0.0.1", port))?;
    listener.set_nonblocking(true)?;

    let mut config = ServerConfig {
        bind: BindAddress::Tcp {
            host: "127.0.0.1".to_owned(),
            port,
        },
        http: HttpVersion::Http1,
        ..ServerConfig::default()
    };
    config.websockets = false;
    config.webtransport = false;

    let sockets = BoundSockets {
        tcp: vec![listener],
        #[cfg(unix)]
        unix: None,
        quic: Vec::new(),
        metrics: Default::default(),
    };

    // `st` builds a current-thread runtime, the shape Granian serves its
    // single-threaded mode on; the default is what Spark's server uses.
    let single_threaded = std::env::args().nth(2).as_deref() == Some("st");
    let runtime = if single_threaded {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
    } else {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()?
    };

    let controller = ShutdownController::new();
    let shutdown = controller.subscribe();
    let drain = DrainCoordinator::new(config.drain_timeout);
    let dispatch = Fixed {
        body: bytes::Bytes::from_static(b"xxxxxxxxxx"),
    };

    println!("Serving on http://127.0.0.1:{port}");
    runtime.block_on(async move {
        serve(sockets, dispatch, Arc::new(config), None, shutdown, drain).await
    })?;
    Ok(())
}
