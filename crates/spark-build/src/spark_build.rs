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

//! Build-time support for Spark applications with native Rust code.
//!
//! Called from the application's `build.rs`, it finds the application's
//! native files, checks them, and writes the code that registers them, which
//! `spark::include_native!()` pulls into the crate:
//!
//! - `src/app/**/route.rs`: route handlers;
//! - `src/app/**/middleware.rs`: middleware for the routes of a directory;
//! - `src/middleware.rs`: middleware for every request, optionally limited by
//!   `pub const MATCHER: &[&str]`;
//! - `src/commands/<name>.rs`: `#[spark::command]` functions that server
//!   JavaScript imports from `spark:native/<name>`.
//!
//! An application that declares its routes in code (`src/routes.ts` or
//! `src/routes/index.ts`) has no `src/app` tree, so its route handlers and
//! route middleware are JavaScript.
//!
//! ```ignore
//! // build.rs
//! fn main() {
//!     spark_build::main();
//! }
//! ```
//!
//! The files stay ordinary modules of the application crate, so they use its
//! dependencies and editors see them as usual.

use std::path::{Path, PathBuf};

/// The name of the generated file in `OUT_DIR`.
pub const GENERATED: &str = "spark_native.rs";

/// Set by `spark` to the paths of [`WATCHED`] that exist, so the build script
/// runs again when one is added or removed.
pub const SOURCE_LAYOUT_VARIABLE: &str = "SPARK_SOURCE_LAYOUT";

/// The paths under `src` whose contents decide the native files.
pub const WATCHED: [&str; 11] = [
    "app",
    "routes.ts",
    "routes.tsx",
    "routes.js",
    "routes.jsx",
    "routes/index.ts",
    "routes/index.tsx",
    "routes/index.js",
    "routes/index.jsx",
    "commands",
    "middleware.rs",
];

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
    Invalid { path: String, message: String },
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
    /// Relative to `src/app`, with `/` separators, as the route
    /// tree names files: `api/users/[id:int]/route.rs`.
    pub path: String,
    pub absolute: PathBuf,
    pub handlers: Vec<Handler>,
}

/// A `middleware.rs` file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MiddlewareFile {
    /// Relative to `src/app` for route middleware; `middleware.rs`
    /// for the global one.
    pub path: String,
    pub absolute: PathBuf,
    /// Whether it takes a `RouteContext` between the request and `next`.
    pub with_context: bool,
    /// Whether it declares `pub const MATCHER`.
    pub matcher: bool,
}

/// A `src/commands/<module>.rs` file and its commands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandFile {
    /// What JavaScript imports it as, after `spark:native/`.
    pub module: String,
    pub absolute: PathBuf,
    pub commands: Vec<String>,
}

/// Everything native in an application.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Project {
    pub routes: Vec<RouteFile>,
    pub middleware: Vec<MiddlewareFile>,
    pub global_middleware: Option<MiddlewareFile>,
    pub commands: Vec<CommandFile>,
}

/// The whole build script: [`generate`], reporting a failure to Cargo as a
/// build error that names the file at fault.
pub fn main() {
    if let Err(error) = generate() {
        // Build scripts talk to Cargo through standard output.
        #[allow(clippy::print_stdout)]
        {
            println!("cargo::error={error}");
        }
    }
}

/// Generate the registration code for the crate being built, reading
/// `CARGO_MANIFEST_DIR` and writing to `OUT_DIR`. Cargo is told to run the
/// build script again whenever the native files change.
pub fn generate() -> Result<(), BuildError> {
    let manifest = std::env::var_os("CARGO_MANIFEST_DIR")
        .ok_or(BuildError::Environment("CARGO_MANIFEST_DIR"))?;
    let out = std::env::var_os("OUT_DIR").ok_or(BuildError::Environment("OUT_DIR"))?;
    let source = Path::new(&manifest).join("src");
    // Directories make Cargo rerun the script when anything inside changes.
    // A path that does not exist would make it rerun on every build, so
    // only existing ones are watched; `spark` names the ones that exist in
    // `SPARK_SOURCE_LAYOUT`, which reruns the script when one appears or goes.
    // Build scripts talk to Cargo through standard output.
    #[allow(clippy::print_stdout)]
    {
        println!("cargo::rerun-if-env-changed={SOURCE_LAYOUT_VARIABLE}");
        for watched in WATCHED {
            let path = source.join(watched);
            if path.exists() {
                println!("cargo::rerun-if-changed={}", path.display());
            }
        }
    }
    let project = scan(&source)?;
    let target = Path::new(&out).join(GENERATED);
    std::fs::write(&target, project.source()).map_err(|error| BuildError::Write {
        path: target.display().to_string(),
        source: error,
    })
}

/// The native files under `source` (the application's `src`), checked.
pub fn scan(source: &Path) -> Result<Project, BuildError> {
    let mut project = Project::default();
    let app = source.join("app");
    if app.is_dir() && !declares_routes(source) {
        walk(&app, "", &mut project)?;
    }
    let global = source.join("middleware.rs");
    if global.is_file() {
        project.global_middleware =
            Some(middleware_file(&global, "middleware.rs".to_owned(), true)?);
    }
    let commands = source.join("commands");
    if commands.is_dir() {
        project.commands = command_files(&commands)?;
    }
    project
        .routes
        .sort_by(|left, right| left.path.cmp(&right.path));
    project
        .middleware
        .sort_by(|left, right| left.path.cmp(&right.path));
    Ok(project)
}

/// Whether the application declares its routes in code, which replaces the
/// `src/app` directory.
pub fn declares_routes(source: &Path) -> bool {
    ["ts", "tsx", "js", "jsx"].iter().any(|extension| {
        source.join(format!("routes.{extension}")).is_file()
            || source.join(format!("routes/index.{extension}")).is_file()
    })
}

/// Directories the route tree leaves out, as the bundler does.
fn hidden(name: &str) -> bool {
    name.starts_with('_') || name.starts_with('.') || name == "node_modules"
}

fn sorted_entries(directory: &Path) -> Result<Vec<std::fs::DirEntry>, BuildError> {
    let read = |source| BuildError::Read {
        path: directory.display().to_string(),
        source,
    };
    let mut entries = std::fs::read_dir(directory)
        .map_err(read)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(read)?;
    entries.sort_by_key(std::fs::DirEntry::file_name);
    Ok(entries)
}

fn walk(directory: &Path, prefix: &str, project: &mut Project) -> Result<(), BuildError> {
    for entry in sorted_entries(directory)? {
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
            walk(&path, &relative, project)?;
        } else if name == "route.rs" {
            project.routes.push(RouteFile {
                handlers: handlers(&path, &relative)?,
                path: relative,
                absolute: path,
            });
        } else if name == "middleware.rs" {
            project
                .middleware
                .push(middleware_file(&path, relative, false)?);
        }
    }
    Ok(())
}

fn parse(path: &Path, relative: &str) -> Result<syn::File, BuildError> {
    let text = std::fs::read_to_string(path).map_err(|source| BuildError::Read {
        path: path.display().to_string(),
        source,
    })?;
    syn::parse_file(&text).map_err(|error| BuildError::Parse {
        path: relative.to_owned(),
        message: error.to_string(),
    })
}

fn invalid(relative: &str, message: String) -> BuildError {
    BuildError::Invalid {
        path: relative.to_owned(),
        message,
    }
}

fn public(function: &syn::ItemFn) -> bool {
    matches!(function.vis, syn::Visibility::Public(_))
}

fn handlers(path: &Path, relative: &str) -> Result<Vec<Handler>, BuildError> {
    let parsed = parse(path, relative)?;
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
            return Err(invalid(
                relative,
                format!(
                    "name the {method} handler `{lower}`, not `{name}`: handlers are lowercase functions"
                ),
            ));
        }
        if !public(function) {
            return Err(invalid(
                relative,
                format!("`{name}` must be `pub` to handle {method} requests"),
            ));
        }
        if function.sig.asyncness.is_none() {
            return Err(invalid(
                relative,
                format!("`{name}` must be an `async fn` to handle {method} requests"),
            ));
        }
        let with_context = match function.sig.inputs.len() {
            1 => false,
            2 => true,
            count => {
                return Err(invalid(
                    relative,
                    format!(
                        "`{name}` takes {count} arguments; a handler takes the request, and optionally a RouteContext"
                    ),
                ));
            }
        };
        found.push(Handler {
            function: name,
            method,
            with_context,
        });
    }
    if found.is_empty() {
        return Err(invalid(
            relative,
            "no handlers; export at least one of `pub async fn get`, `post`, `put`, `patch`, `delete`, `head` or `options`".to_owned(),
        ));
    }
    Ok(found)
}

fn middleware_file(
    path: &Path,
    relative: String,
    global: bool,
) -> Result<MiddlewareFile, BuildError> {
    let parsed = parse(path, &relative)?;
    let mut function = None;
    let mut matcher = false;
    for item in &parsed.items {
        match item {
            syn::Item::Fn(found) if found.sig.ident == "middleware" => function = Some(found),
            syn::Item::Const(constant) if constant.ident == "MATCHER" => {
                if !global {
                    return Err(invalid(
                        &relative,
                        "only src/middleware.rs takes a MATCHER; middleware in a route directory applies to that directory".to_owned(),
                    ));
                }
                if !matches!(constant.vis, syn::Visibility::Public(_)) {
                    return Err(invalid(&relative, "`MATCHER` must be `pub`".to_owned()));
                }
                matcher = true;
            }
            _ => {}
        }
    }
    let Some(function) = function else {
        return Err(invalid(
            &relative,
            "export the middleware as `pub async fn middleware(request: Request, next: Next)`"
                .to_owned(),
        ));
    };
    if !public(function) || function.sig.asyncness.is_none() {
        return Err(invalid(
            &relative,
            "`middleware` must be a `pub async fn`".to_owned(),
        ));
    }
    let with_context = match function.sig.inputs.len() {
        2 => false,
        3 => true,
        count => {
            return Err(invalid(
                &relative,
                format!(
                    "`middleware` takes {count} arguments; it takes the request, optionally a RouteContext, and next"
                ),
            ));
        }
    };
    Ok(MiddlewareFile {
        path: relative,
        absolute: path.to_path_buf(),
        with_context,
        matcher,
    })
}

fn is_command(function: &syn::ItemFn) -> bool {
    function.attrs.iter().any(|attribute| {
        attribute
            .path()
            .segments
            .last()
            .is_some_and(|segment| segment.ident == "command")
    })
}

fn command_files(directory: &Path) -> Result<Vec<CommandFile>, BuildError> {
    let mut files = Vec::new();
    for entry in sorted_entries(directory)? {
        let path = entry.path();
        let Some(module) = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_suffix(".rs"))
        else {
            continue;
        };
        let relative = format!("commands/{module}.rs");
        if module == "mod" {
            return Err(invalid(
                &relative,
                "each command file is a module of its own; mod.rs is not one".to_owned(),
            ));
        }
        let valid = module.chars().all(|character| {
            character.is_ascii_lowercase() || character.is_ascii_digit() || character == '_'
        });
        if !valid {
            return Err(invalid(
                &relative,
                "name command files with lowercase letters, digits and `_`; the name is what JavaScript imports".to_owned(),
            ));
        }
        let parsed = parse(&path, &relative)?;
        let mut commands = Vec::new();
        for item in &parsed.items {
            let syn::Item::Fn(function) = item else {
                continue;
            };
            if !is_command(function) {
                continue;
            }
            if !public(function) {
                return Err(invalid(
                    &relative,
                    format!("the command `{}` must be `pub`", function.sig.ident),
                ));
            }
            commands.push(function.sig.ident.to_string());
        }
        if commands.is_empty() {
            return Err(invalid(
                &relative,
                "no commands; mark functions with `#[spark::command]`".to_owned(),
            ));
        }
        files.push(CommandFile {
            module: module.to_owned(),
            absolute: path,
            commands,
        });
    }
    Ok(files)
}

fn include(source: &mut String, path: &Path, module: &str) {
    // `{:?}` writes a Rust string literal, escapes included.
    source.push_str(&format!(
        "#[path = {:?}]\nmod {module};\n\n",
        path.display().to_string()
    ));
}

impl Project {
    /// The generated Rust source registering the project's native files.
    pub fn source(&self) -> String {
        let mut source = String::from("// Generated by spark-build. Do not edit.\n\n");
        for (index, file) in self.routes.iter().enumerate() {
            include(&mut source, &file.absolute, &format!("spark_route_{index}"));
        }
        for (index, file) in self.middleware.iter().enumerate() {
            include(
                &mut source,
                &file.absolute,
                &format!("spark_middleware_{index}"),
            );
        }
        if let Some(file) = &self.global_middleware {
            include(&mut source, &file.absolute, "spark_global_middleware");
        }
        for (index, file) in self.commands.iter().enumerate() {
            include(
                &mut source,
                &file.absolute,
                &format!("spark_commands_{index}"),
            );
        }

        source.push_str(
            "/// The native code of this application, for `SparkBuilder::native`.\npub fn native() -> ::spark::route::Native {\n    ::spark::route::Native::new()",
        );
        for (index, file) in self.routes.iter().enumerate() {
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
        for (index, file) in self.middleware.iter().enumerate() {
            source.push_str(&format!(
                "\n        .middleware({:?}, ::spark::route::{}(spark_middleware_{index}::middleware))",
                file.path,
                middleware_adapter(file)
            ));
        }
        if let Some(file) = &self.global_middleware {
            let matcher = if file.matcher {
                "Some(spark_global_middleware::MATCHER)"
            } else {
                "None"
            };
            source.push_str(&format!(
                "\n        .global_middleware(::spark::route::{}(spark_global_middleware::middleware), {matcher})",
                middleware_adapter(file)
            ));
        }
        for (index, file) in self.commands.iter().enumerate() {
            let commands: Vec<String> = file
                .commands
                .iter()
                .map(|command| format!("spark_commands_{index}::{command}"))
                .collect();
            source.push_str(&format!(
                "\n        .commands(::spark::command::Plugin::native({:?}).commands(::spark::commands![{}]))",
                file.module,
                commands.join(", ")
            ));
        }
        source.push_str("\n}\n");
        source
    }
}

fn middleware_adapter(file: &MiddlewareFile) -> &'static str {
    if file.with_context {
        "middleware_with_context"
    } else {
        "middleware_without_context"
    }
}
