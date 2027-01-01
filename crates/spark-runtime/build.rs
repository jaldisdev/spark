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

//! Embeds the JavaScript of the runtime's extensions in the binary.
//!
//! Without a startup snapshot, deno_core reads an extension's JavaScript at
//! runtime from the source paths recorded when its crate was compiled, which
//! exist only on the machine that built the binary. This writes those sources
//! into `extension_sources.rs` as `include_str!`s; the runtime hands them to
//! the extensions in place of the paths.

use std::collections::BTreeMap;
use std::error::Error;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use deno_core::{Extension, ExtensionFileSource, ExtensionFileSourceCode};

fn main() -> Result<(), Box<dyn Error>> {
    let manifest_directory = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR")?);
    let mut sources = BTreeMap::<String, PathBuf>::new();

    // The same extensions the runtime creates; only their file lists are read.
    let extensions = [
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
    ];
    for extension in &extensions {
        collect(extension, &mut sources)?;
    }

    // Spark's own extension is defined in this crate, so its files are listed
    // here rather than read off the extension.
    let own = manifest_directory.join("js");
    println!("cargo::rerun-if-changed={}", own.display());
    for entry in std::fs::read_dir(&own)? {
        let path = entry?.path();
        if path.extension().is_some_and(|extension| extension == "js") {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or_else(|| format!("{} has no UTF-8 name", path.display()))?;
            sources.insert(format!("ext:spark_bootstrap/{name}"), path.clone());
        }
    }

    let mut code = String::from("pub(crate) static EXTENSION_SOURCES: &[(&str, &str)] = &[\n");
    for (specifier, path) in &sources {
        let path = path
            .to_str()
            .ok_or_else(|| format!("{} is not a UTF-8 path", path.display()))?;
        writeln!(code, "    ({specifier:?}, include_str!({path:?})),")?;
    }
    code.push_str("];\n");
    let out = PathBuf::from(std::env::var("OUT_DIR")?).join("extension_sources.rs");
    std::fs::write(out, code)?;
    Ok(())
}

/// Every file of `extension` that would otherwise be read from disk.
fn collect(
    extension: &Extension,
    sources: &mut BTreeMap<String, PathBuf>,
) -> Result<(), Box<dyn Error>> {
    let lists: [&[ExtensionFileSource]; 4] = [
        &extension.js_files,
        &extension.esm_files,
        &extension.lazy_loaded_esm_files,
        &extension.lazy_loaded_js_files,
    ];
    for file in lists.into_iter().flatten() {
        // The variant deno_core reads from disk; it is deprecated for
        // construction, not for inspection.
        #[allow(deprecated)]
        if let ExtensionFileSourceCode::LoadedFromFsDuringSnapshot(path) = &file.code {
            let path = Path::new(path);
            if !path.is_file() {
                return Err(
                    format!("{}: {} does not exist", file.specifier, path.display()).into(),
                );
            }
            sources.insert(file.specifier.to_owned(), path.to_path_buf());
        }
    }
    Ok(())
}
