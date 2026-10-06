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

//! Build-time support for Spark applications with native Rust code.
//!
//! Called from the application's `build.rs`, it finds the `route.rs` files
//! under `src/routes`, checks their handlers and writes the code that
//! registers them, which `spark::include_native!()` pulls into the crate:
//!
//! ```ignore
//! // build.rs
//! fn main() {
//!     if let Err(error) = spark_build::generate() {
//!         panic!("{error}");
//!     }
//! }
//! ```
//!
//! The route files stay ordinary modules of the application crate, so they
//! use its dependencies and editors see them as usual.

use std::path::{Path, PathBuf};

/// The name of the generated file in `OUT_DIR`.
pub const GENERATED: &str = "spark_native.rs";

/// Handler names, lowercase as Rust names its functions, and the HTTP method
/// each one answers.
const METHODS: [(&str, &str); 7] = [
    ("get", "GET"),
    ("post", "POST"),
    ("put", "PUT"),
    ("patch", "PATCH"),
    ("delete", "DELETE"),
    ("head", "HEAD"),
    ("options", "OPTIONS"),
];

#[derive(Debug, thiserror::Error)]
pub enum BuildError {
    #[error("{0} is not set; spark_build::generate() runs from a build script")]
    Environment(&'static str),
    #[error("reading {path}: {source}")]
    Read {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("writing {path}: {source}")]
    Write {
        path: String,
        #[source]
        source: std::io::Error,
    },
    #[error("{path}: {message}")]
    Parse { path: String, message: String },
    #[error("{path}: {message}")]
    Handler { path: String, message: String },
}

/// A handler found in a route file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Handler {
    /// The function's name, such as `get`.
    pub function: String,
    pub method: &'static str,
    /// Whether it takes a `RouteContext` after the request.
    pub with_context: bool,
}

/// A `route.rs` file and its handlers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteFile {
    /// Relative to the routes directory, with `/` separators, as the route
    /// tree names files: `api/users/[id:int]/route.rs`.
    pub path: String,
    pub absolute: PathBuf,
    pub handlers: Vec<Handler>,
}

/// Generate the registration code for the crate being built, reading
/// `CARGO_MANIFEST_DIR` and writing to `OUT_DIR`. Cargo is told to run the
/// build script again whenever the routes change.
pub fn generate() -> Result<(), BuildError> {
    let manifest = std::env::var_os("CARGO_MANIFEST_DIR")
        .ok_or(BuildError::Environment("CARGO_MANIFEST_DIR"))?;
    let out = std::env::var_os("OUT_DIR").ok_or(BuildError::Environment("OUT_DIR"))?;
    let routes = Path::new(&manifest).join("src/routes");
    // A directory makes Cargo rerun the script when anything inside changes.
    // Build scripts talk to Cargo through standard output.
    #[allow(clippy::print_stdout)]
    {
        println!("cargo::rerun-if-changed={}", routes.display());
    }
    let files = scan(&routes)?;
    let target = Path::new(&out).join(GENERATED);
    std::fs::write(&target, source(&files)).map_err(|source| BuildError::Write {
        path: target.display().to_string(),
        source,
    })
}

/// Every `route.rs` under `routes`, with its handlers checked.
pub fn scan(routes: &Path) -> Result<Vec<RouteFile>, BuildError> {
    let mut files = Vec::new();
    if routes.is_dir() {
        walk(routes, "", &mut files)?;
    }
    files.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(files)
}

/// Directories the route tree leaves out, as the bundler does.
fn hidden(name: &str) -> bool {
    name.starts_with('_') || name.starts_with('.') || name == "node_modules"
}

fn walk(directory: &Path, prefix: &str, files: &mut Vec<RouteFile>) -> Result<(), BuildError> {
    let read = |source| BuildError::Read {
        path: directory.display().to_string(),
        source,
    };
    let mut entries = std::fs::read_dir(directory)
        .map_err(read)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(read)?;
    entries.sort_by_key(std::fs::DirEntry::file_name);
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        if hidden(&name) {
            continue;
        }
        let path = entry.path();
        let relative = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        if path.is_dir() {
            walk(&path, &relative, files)?;
        } else if name == "route.rs" {
            files.push(RouteFile {
                handlers: handlers(&path, &relative)?,
                path: relative,
                absolute: path,
            });
        }
    }
    Ok(())
}

fn handlers(path: &Path, relative: &str) -> Result<Vec<Handler>, BuildError> {
    let text = std::fs::read_to_string(path).map_err(|source| BuildError::Read {
        path: path.display().to_string(),
        source,
    })?;
    let parsed = syn::parse_file(&text).map_err(|error| BuildError::Parse {
        path: relative.to_owned(),
        message: error.to_string(),
    })?;
    let problem = |message: String| BuildError::Handler {
        path: relative.to_owned(),
        message,
    };

    let mut found = Vec::new();
    for item in &parsed.items {
        let syn::Item::Fn(function) = item else {
            continue;
        };
        let name = function.sig.ident.to_string();
        let lower = name.to_ascii_lowercase();
        let Some((_, method)) = METHODS.iter().find(|(handler, _)| *handler == lower) else {
            continue;
        };
        if name != lower {
            return Err(problem(format!(
                "name the {method} handler `{lower}`, not `{name}`: handlers are lowercase functions"
            )));
        }
        if !matches!(function.vis, syn::Visibility::Public(_)) {
            return Err(problem(format!(
                "`{name}` must be `pub` to handle {method} requests"
            )));
        }
        if function.sig.asyncness.is_none() {
            return Err(problem(format!(
                "`{name}` must be an `async fn` to handle {method} requests"
            )));
        }
        let with_context = match function.sig.inputs.len() {
            1 => false,
            2 => true,
            count => {
                return Err(problem(format!(
                    "`{name}` takes {count} arguments; a handler takes the request, and optionally a RouteContext"
                )));
            }
        };
        found.push(Handler {
            function: name,
            method,
            with_context,
        });
    }
    if found.is_empty() {
        return Err(problem(
            "no handlers; export at least one of `pub async fn get`, `post`, `put`, `patch`, `delete`, `head` or `options`"
                .to_owned(),
        ));
    }
    Ok(found)
}

/// The generated Rust source registering `files`.
pub fn source(files: &[RouteFile]) -> String {
    let mut source = String::from("// Generated by spark-build. Do not edit.\n\n");
    for (index, file) in files.iter().enumerate() {
        // `{:?}` writes a Rust string literal, escapes included.
        source.push_str(&format!(
            "#[path = {:?}]\nmod spark_route_{index};\n\n",
            file.absolute.display().to_string()
        ));
    }
    source.push_str(
        "/// The native routes of this application, for `SparkBuilder::native`.\npub fn native() -> ::spark::route::Native {\n    ::spark::route::Native::new()",
    );
    for (index, file) in files.iter().enumerate() {
        source.push_str(&format!(
            "\n        .file(\n            {:?},\n            ::spark::route::RouteFile::new()",
            file.path
        ));
        for handler in &file.handlers {
            let adapter = if handler.with_context {
                "with_context"
            } else {
                "without_context"
            };
            source.push_str(&format!(
                "\n                .handler(::spark::route::Method::{}, ::spark::route::{adapter}(spark_route_{index}::{}))",
                handler.method, handler.function
            ));
        }
        source.push_str(",\n        )");
    }
    source.push_str("\n}\n");
    source
}
