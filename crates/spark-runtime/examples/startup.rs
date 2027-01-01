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

//! Measure how long creating a runtime and loading a bundle take.
//!
//! Run: `cargo run --release --example startup -- [<bundle directory> <entry file>]`

#![allow(clippy::print_stdout, clippy::print_stderr)]

use std::path::PathBuf;
use std::time::Instant;

use spark_runtime::{RuntimeSettings, SparkRuntime};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut arguments = std::env::args().skip(1);
    let bundle = arguments
        .next()
        .map(PathBuf::from)
        .zip(arguments.next().map(PathBuf::from));
    for round in 0..5 {
        let started = Instant::now();
        let mut runtime = match &bundle {
            Some((root, _)) => SparkRuntime::with_bundle(root, &RuntimeSettings::default())?,
            None => SparkRuntime::new()?,
        };
        let created = started.elapsed();
        if let Some((_, entry)) = &bundle {
            runtime.load_handler(entry).await?;
        }
        println!(
            "round {round}: created in {created:?}, ready in {:?}",
            started.elapsed()
        );
    }
    Ok(())
}
