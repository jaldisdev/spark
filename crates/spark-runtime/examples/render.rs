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

//! Render one request against a built server bundle and print the response.
//!
//! Run: `cargo run --example render -- <bundle directory> <entry file> [path]`

#![allow(clippy::print_stdout, clippy::print_stderr)]

use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Instant;

use spark_runtime::{BridgeRequest, PendingResponse, RuntimeSettings, SparkRuntime};

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let mut arguments = std::env::args().skip(1);
    let (Some(root), Some(entry)) = (arguments.next(), arguments.next()) else {
        eprintln!("usage: render <bundle directory> <entry file> [path]");
        return ExitCode::FAILURE;
    };
    let path = arguments.next().unwrap_or_else(|| "/".to_owned());
    match render(PathBuf::from(root), PathBuf::from(entry), path).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

async fn render(
    root: PathBuf,
    entry: PathBuf,
    path: String,
) -> Result<(), Box<dyn std::error::Error>> {
    let started = Instant::now();
    let mut runtime = SparkRuntime::with_bundle(&root, &RuntimeSettings::default())?;
    runtime.load_handler(&entry).await?;
    eprintln!("loaded in {:?}", started.elapsed());

    let started = Instant::now();
    let PendingResponse { head, mut body } = runtime.dispatch(
        BridgeRequest {
            method: "GET".to_owned(),
            url: format!("http://localhost{path}"),
            headers: Vec::new(),
            context: None,
        },
        None,
    )?;
    let reading = async move {
        let head = head.await??;
        println!("{} {:?}", head.status, head.headers);
        let mut index = 0;
        while let Some(chunk) = body.recv().await {
            let chunk = chunk?;
            eprintln!("-- chunk {index} after {:?}", started.elapsed());
            println!("{}", String::from_utf8_lossy(&chunk));
            index += 1;
        }
        Ok::<(), Box<dyn std::error::Error>>(())
    };
    let (looped, read) = tokio::join!(runtime.run_event_loop(), reading);
    looped?;
    read
}
