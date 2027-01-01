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

use std::path::{Path, PathBuf};

use deno_core::error::ModuleLoaderError;
use deno_core::{
    ModuleLoadOptions, ModuleLoadReferrer, ModuleLoadResponse, ModuleLoader, ModuleResolveResponse,
    ModuleSource, ModuleSourceCode, ModuleSpecifier, ModuleType, ResolutionKind, resolve_import,
};
use deno_error::JsErrorBox;

use crate::command::Plugins;

/// The single Node.js module Spark answers for. React's server renderer and
/// the RSC bundler both look for `AsyncLocalStorage` there; the runtime's own
/// implementation is handed out instead.
const ASYNC_HOOKS: &str = "node:async_hooks";

// Node's built-in modules, which code written for Node may import without the `node:` scheme.
// Read as their `node:` names, they are refused with a message saying what they are.
const NODE_BUILT_INS: &[&str] = &[
    "assert",
    "async_hooks",
    "buffer",
    "child_process",
    "cluster",
    "console",
    "constants",
    "crypto",
    "dgram",
    "diagnostics_channel",
    "dns",
    "domain",
    "events",
    "fs",
    "fs/promises",
    "http",
    "http2",
    "https",
    "inspector",
    "module",
    "net",
    "os",
    "path",
    "perf_hooks",
    "process",
    "punycode",
    "querystring",
    "readline",
    "repl",
    "stream",
    "stream/promises",
    "stream/web",
    "string_decoder",
    "sys",
    "timers",
    "timers/promises",
    "tls",
    "trace_events",
    "tty",
    "url",
    "util",
    "util/types",
    "v8",
    "vm",
    "wasi",
    "worker_threads",
    "zlib",
];
const ASYNC_HOOKS_SOURCE: &str = "const { AsyncLocalStorage } = globalThis;\n\
     export { AsyncLocalStorage };\n\
     export default { AsyncLocalStorage };\n";

/// Loads an application's prebuilt server bundles.
///
/// Only files under the bundle root are served, so a compromised or mistaken
/// import cannot reach the rest of the filesystem.
pub(crate) struct BundleModuleLoader {
    root: PathBuf,
    plugins: Plugins,
}

impl BundleModuleLoader {
    pub(crate) fn new(root: &Path, plugins: Plugins) -> std::io::Result<Self> {
        Ok(Self {
            root: root.canonicalize()?,
            plugins,
        })
    }

    fn read(
        &self,
        specifier: &ModuleSpecifier,
        referrer: Option<&ModuleLoadReferrer>,
    ) -> Result<ModuleSource, ModuleLoaderError> {
        if specifier.as_str() == ASYNC_HOOKS {
            return Ok(ModuleSource::new(
                ModuleType::JavaScript,
                ModuleSourceCode::String(ASYNC_HOOKS_SOURCE.to_owned().into()),
                specifier,
                None,
            ));
        }
        if specifier.scheme() == "spark" {
            return self.plugin_module(specifier);
        }
        if specifier.scheme() == "node" {
            // Bundles are minified and chunked, so the importer is the only lead to the package
            let importer = referrer.map_or_else(String::new, |referrer| {
                format!(
                    " (imported by {}:{}:{})",
                    referrer.specifier, referrer.line_number, referrer.column_number
                )
            });
            return Err(JsErrorBox::type_error(format!(
                "'{specifier}' is not available{importer}: Spark's server runtime provides web-standard APIs only"
            )));
        }
        if specifier.scheme() != "file" {
            return Err(JsErrorBox::type_error(format!(
                "'{specifier}' cannot be loaded: server bundles may only import their own files"
            )));
        }

        let path = specifier
            .to_file_path()
            .map_err(|()| JsErrorBox::type_error(format!("'{specifier}' is not a file path")))?;
        let path = path
            .canonicalize()
            .map_err(|error| JsErrorBox::generic(format!("loading '{specifier}': {error}")))?;
        if !path.starts_with(&self.root) {
            return Err(JsErrorBox::type_error(format!(
                "'{specifier}' lies outside the server bundle"
            )));
        }
        let module_type = match path.extension().and_then(|extension| extension.to_str()) {
            Some("json") => ModuleType::Json,
            _ => ModuleType::JavaScript,
        };
        let code = std::fs::read(&path)
            .map_err(|error| JsErrorBox::generic(format!("loading '{specifier}': {error}")))?;
        Ok(ModuleSource::new(
            module_type,
            ModuleSourceCode::Bytes(code.into_boxed_slice().into()),
            specifier,
            None,
        ))
    }
}

impl BundleModuleLoader {
    fn plugin_module(
        &self,
        specifier: &ModuleSpecifier,
    ) -> Result<ModuleSource, ModuleLoaderError> {
        let path = specifier.path();
        let key = match path.strip_prefix("plugin/") {
            Some(name) => Some(name),
            None => path.starts_with("native/").then_some(path),
        };
        let source = key
            .and_then(|key| self.plugins.module_source(key))
            .ok_or_else(|| {
                JsErrorBox::type_error(format!("'{specifier}' names no registered plugin"))
            })?;
        Ok(ModuleSource::new(
            ModuleType::JavaScript,
            ModuleSourceCode::String(source.into()),
            specifier,
            None,
        ))
    }
}

impl ModuleLoader for BundleModuleLoader {
    fn resolve(
        &self,
        specifier: &str,
        referrer: &str,
        _kind: ResolutionKind,
    ) -> ModuleResolveResponse {
        if NODE_BUILT_INS.contains(&specifier) {
            return ModuleSpecifier::parse(&format!("node:{specifier}"))
                .map_err(JsErrorBox::from_err);
        }
        resolve_import(specifier, referrer).map_err(JsErrorBox::from_err)
    }

    fn load(
        &self,
        module_specifier: &ModuleSpecifier,
        maybe_referrer: Option<&ModuleLoadReferrer>,
        _options: ModuleLoadOptions,
    ) -> ModuleLoadResponse {
        ModuleLoadResponse::Sync(self.read(module_specifier, maybe_referrer))
    }
}
