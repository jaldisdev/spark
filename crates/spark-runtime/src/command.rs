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

//! Rust functions that server-side JavaScript calls.
//!
//! A [`Plugin`] groups commands under a name and carries the state they share.
//! JavaScript reaches them as `import { tree } from 'spark:plugin/localization'`;
//! that module is generated from the registry when it is imported, so the
//! Rust definitions are the only source of truth. Arguments and results cross
//! as JSON-shaped values.

use std::any::{Any, TypeId};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::Value;

/// What a command can see of the request that is calling it.
#[derive(Debug, Clone)]
pub struct RequestInfo {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
}

impl RequestInfo {
    /// The first value of a header, compared case-insensitively.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(candidate, _)| candidate.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    /// A cookie sent with the request.
    pub fn cookie(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .filter(|(candidate, _)| candidate.eq_ignore_ascii_case("cookie"))
            .flat_map(|(_, value)| value.split(';'))
            .filter_map(|pair| pair.trim().split_once('='))
            .find(|(candidate, _)| *candidate == name)
            .map(|(_, value)| value)
    }
}

/// The calling side of a command: the request it runs for, if any, and the
/// state its plugin registered.
#[derive(Clone)]
pub struct CommandContext {
    request: Option<Arc<RequestInfo>>,
    state: Arc<StateMap>,
}

impl CommandContext {
    pub(crate) fn new(request: Option<Arc<RequestInfo>>, state: Arc<StateMap>) -> Self {
        Self { request, state }
    }

    /// The request being served. `None` for calls made outside a request, such
    /// as module initialisation.
    pub fn request(&self) -> Option<&RequestInfo> {
        self.request.as_deref()
    }

    /// State the plugin registered with [`Plugin::state`].
    pub fn state<T: Send + Sync + 'static>(&self) -> Result<Arc<T>, CommandError> {
        self.state
            .get(&TypeId::of::<T>())
            .and_then(|value| Arc::clone(value).downcast::<T>().ok())
            .ok_or_else(|| {
                CommandError::new(format!(
                    "no state of type {} was registered",
                    std::any::type_name::<T>()
                ))
            })
    }
}

/// A failure reported to JavaScript as a thrown `Error`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct CommandError {
    message: String,
}

impl CommandError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

pub type CommandFuture = Pin<Box<dyn Future<Output = Result<Value, CommandError>>>>;
type SyncCall = dyn Fn(CommandContext, Vec<Value>) -> Result<Value, CommandError> + Send + Sync;
type AsyncCall = dyn Fn(CommandContext, Vec<Value>) -> CommandFuture + Send + Sync;

#[derive(Clone)]
pub enum CommandCall {
    /// Answers before returning; JavaScript gets the value directly.
    Sync(Arc<SyncCall>),
    /// Answers later; JavaScript gets a promise.
    Async(Arc<AsyncCall>),
}

/// The TypeScript shape of a command, for generated declarations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Signature {
    pub parameters: Vec<(String, String)>,
    pub returns: String,
}

#[derive(Clone)]
pub struct Command {
    pub name: &'static str,
    pub call: CommandCall,
    pub signature: Signature,
}

type StateMap = HashMap<TypeId, Arc<dyn Any + Send + Sync>>;

/// Commands under one name, and the state they share.
#[derive(Clone)]
pub struct Plugin {
    name: String,
    /// Native command files are modules of their own, `spark:native/<name>`,
    /// apart from the plugins of `spark:plugin/<name>`.
    native: bool,
    commands: Vec<Command>,
    state: StateMap,
}

impl Plugin {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            native: false,
            commands: Vec::new(),
            state: HashMap::new(),
        }
    }

    /// The commands of an application's `src/commands/<name>.rs`, which
    /// JavaScript imports from `spark:native/<name>`.
    pub fn native(name: impl Into<String>) -> Self {
        Self {
            native: true,
            ..Self::new(name)
        }
    }

    /// Add shared state values, keeping any of the same type already there.
    pub fn with_states(
        mut self,
        states: impl IntoIterator<Item = (TypeId, Arc<dyn Any + Send + Sync>)>,
    ) -> Self {
        for (type_id, value) in states {
            self.state.entry(type_id).or_insert(value);
        }
        self
    }

    pub fn is_native(&self) -> bool {
        self.native
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn command(mut self, command: Command) -> Self {
        self.commands.push(command);
        self
    }

    pub fn commands(mut self, commands: impl IntoIterator<Item = Command>) -> Self {
        self.commands.extend(commands);
        self
    }

    /// Shared state, available to every command of this plugin through
    /// [`CommandContext::state`]. One value per type.
    pub fn state<T: Send + Sync + 'static>(mut self, value: T) -> Self {
        self.state.insert(TypeId::of::<T>(), Arc::new(value));
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PluginError {
    #[error("the plugin name '{0}' may only contain lowercase letters, digits, '-' and '_'")]
    InvalidName(String),
    #[error("two plugins are named '{0}'")]
    DuplicatePlugin(String),
    #[error("plugin '{plugin}' defines the command '{command}' twice")]
    DuplicateCommand { plugin: String, command: String },
}

struct RegisteredPlugin {
    commands: HashMap<&'static str, Command>,
    order: Vec<&'static str>,
    state: Arc<StateMap>,
}

/// Every plugin of an application, shared by all isolates.
#[derive(Clone, Default)]
pub struct Plugins {
    plugins: Arc<HashMap<String, RegisteredPlugin>>,
}

impl std::fmt::Debug for Plugins {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut names: Vec<&String> = self.plugins.keys().collect();
        names.sort();
        formatter
            .debug_struct("Plugins")
            .field("names", &names)
            .finish()
    }
}

impl Plugins {
    pub fn new(plugins: impl IntoIterator<Item = Plugin>) -> Result<Self, PluginError> {
        let mut registered = HashMap::new();
        for plugin in plugins {
            let valid = !plugin.name.is_empty()
                && plugin.name.chars().all(|character| {
                    character.is_ascii_lowercase()
                        || character.is_ascii_digit()
                        || character == '-'
                        || character == '_'
                });
            if !valid {
                return Err(PluginError::InvalidName(plugin.name));
            }
            let mut commands = HashMap::new();
            let mut order = Vec::new();
            for command in plugin.commands {
                if commands.contains_key(command.name) {
                    return Err(PluginError::DuplicateCommand {
                        plugin: plugin.name,
                        command: command.name.to_owned(),
                    });
                }
                order.push(command.name);
                commands.insert(command.name, command);
            }
            // The key is also how JavaScript names the plugin when invoking it.
            let key = if plugin.native {
                format!("native/{}", plugin.name)
            } else {
                plugin.name
            };
            if registered.contains_key(&key) {
                return Err(PluginError::DuplicatePlugin(key));
            }
            registered.insert(
                key,
                RegisteredPlugin {
                    commands,
                    order,
                    state: Arc::new(plugin.state),
                },
            );
        }
        Ok(Self {
            plugins: Arc::new(registered),
        })
    }

    pub(crate) fn find(
        &self,
        plugin: &str,
        command: &str,
    ) -> Result<(&Command, Arc<StateMap>), CommandError> {
        let registered = self
            .plugins
            .get(plugin)
            .ok_or_else(|| CommandError::new(format!("there is no plugin named '{plugin}'")))?;
        let found = registered.commands.get(command).ok_or_else(|| {
            CommandError::new(format!("plugin '{plugin}' has no command '{command}'"))
        })?;
        Ok((found, Arc::clone(&registered.state)))
    }

    /// The source of `spark:plugin/<name>` (or `spark:native/<name>` for the
    /// key `native/<name>`), or `None` if there is no such plugin.
    pub(crate) fn module_source(&self, plugin: &str) -> Option<String> {
        let registered = self.plugins.get(plugin)?;
        let plugin_literal = serde_json::to_string(plugin).ok()?;
        let mut source = String::from(
            "const { invoke, invokeSync } = globalThis[Symbol.for('spark.commands')];\n",
        );
        for name in &registered.order {
            let command = registered.commands.get(name)?;
            let name_literal = serde_json::to_string(name).ok()?;
            let call = match command.call {
                CommandCall::Sync(_) => "invokeSync",
                CommandCall::Async(_) => "invoke",
            };
            source.push_str(&format!(
                "export const {name} = (...parameters) => {call}({plugin_literal}, {name_literal}, parameters);\n"
            ));
        }
        Some(source)
    }

    /// TypeScript declarations for every `spark:plugin/*` module.
    pub fn typescript_declarations(&self) -> String {
        let mut names: Vec<&String> = self.plugins.keys().collect();
        names.sort();
        let mut output = String::from("// Generated by Spark. Do not edit.\n");
        for name in names {
            let Some(registered) = self.plugins.get(name) else {
                continue;
            };
            let module = if name.starts_with("native/") {
                format!("spark:{name}")
            } else {
                format!("spark:plugin/{name}")
            };
            output.push_str(&format!("\ndeclare module '{module}' {{\n"));
            for command_name in &registered.order {
                let Some(command) = registered.commands.get(command_name) else {
                    continue;
                };
                let parameters: Vec<String> = command
                    .signature
                    .parameters
                    .iter()
                    .map(|(parameter, kind)| format!("{parameter}: {kind}"))
                    .collect();
                let returns = match command.call {
                    CommandCall::Sync(_) => command.signature.returns.clone(),
                    CommandCall::Async(_) => format!("Promise<{}>", command.signature.returns),
                };
                output.push_str(&format!(
                    "  export function {command_name}({}): {returns};\n",
                    parameters.join(", ")
                ));
            }
            output.push_str("}\n");
        }
        output
    }
}

/// Used by the code `#[spark::command]` generates; not a public API.
#[doc(hidden)]
pub mod __private {
    use std::fmt::Display;

    use serde::Serialize;
    use serde::de::DeserializeOwned;
    use serde_json::Value;

    use super::CommandError;

    /// The next positional argument. A missing one reads as `null`, so an
    /// `Option` parameter may be left out.
    pub fn parameter<T: DeserializeOwned>(
        parameters: &mut impl Iterator<Item = Value>,
        name: &str,
    ) -> Result<T, CommandError> {
        serde_json::from_value(parameters.next().unwrap_or(Value::Null))
            .map_err(|error| CommandError::new(format!("argument '{name}': {error}")))
    }

    pub fn finish_value<T: Serialize>(value: T) -> Result<Value, CommandError> {
        serde_json::to_value(value).map_err(|error| {
            CommandError::new(format!("the result could not be serialized: {error}"))
        })
    }

    pub fn finish_result<T: Serialize, E: Display>(
        result: Result<T, E>,
    ) -> Result<Value, CommandError> {
        finish_value(result.map_err(|error| CommandError::new(error.to_string()))?)
    }
}

pub(crate) mod ops {
    use std::cell::RefCell;
    use std::panic::AssertUnwindSafe;
    use std::rc::Rc;

    use deno_core::{OpState, op2};
    use deno_error::JsErrorBox;
    use futures_util::FutureExt as _;
    use serde_json::Value;

    use super::{CommandCall, CommandContext, CommandError, Plugins};
    use crate::bridge::Exchanges;

    /// The op macro refuses `serde_json::Value` by name; this carries the same
    /// value across.
    #[derive(serde::Serialize, serde::Deserialize)]
    #[serde(transparent)]
    pub(crate) struct Json(Value);

    /// Requests are identified by their exchange id; calls made outside any
    /// request pass a negative number.
    fn context_for(
        state: &OpState,
        plugin: &str,
        command: &str,
        request: i32,
    ) -> Result<(CommandCall, CommandContext), JsErrorBox> {
        let plugins = state.borrow::<Plugins>();
        let (found, shared) = plugins
            .find(plugin, command)
            .map_err(|error| JsErrorBox::type_error(error.to_string()))?;
        let request = u32::try_from(request)
            .ok()
            .and_then(|id| state.borrow::<Exchanges>().request_info(id));
        Ok((found.call.clone(), CommandContext::new(request, shared)))
    }

    fn into_js(plugin: &str, command: &str, error: &CommandError) -> JsErrorBox {
        JsErrorBox::generic(format!("{plugin}.{command}: {}", error.message()))
    }

    // As JSON text rather than through serde_v8, whose objects have no prototype: React refuses
    // to pass those to client components, and a command's result often ends up there.
    fn text(
        plugin: &str,
        command: &str,
        result: Result<Value, CommandError>,
    ) -> Result<String, JsErrorBox> {
        let value = result.map_err(|error| into_js(plugin, command, &error))?;
        serde_json::to_string(&value).map_err(|error| {
            JsErrorBox::generic(format!(
                "{plugin}.{command}: the result is not JSON: {error}"
            ))
        })
    }

    fn panicked(plugin: &str, command: &str) -> JsErrorBox {
        tracing::error!(plugin, command, "a command panicked");
        JsErrorBox::generic(format!("{plugin}.{command}: the command panicked"))
    }

    #[op2]
    #[string]
    pub(crate) async fn op_spark_invoke(
        state: Rc<RefCell<OpState>>,
        #[string] plugin: String,
        #[string] command: String,
        #[serde] parameters: Vec<Json>,
        #[smi] request: i32,
    ) -> Result<String, JsErrorBox> {
        let parameters: Vec<Value> = parameters.into_iter().map(|Json(value)| value).collect();
        let (call, context) = context_for(&state.borrow(), &plugin, &command, request)?;
        let future = match call {
            CommandCall::Async(call) => {
                std::panic::catch_unwind(AssertUnwindSafe(|| call(context, parameters)))
                    .map_err(|_| panicked(&plugin, &command))?
            }
            CommandCall::Sync(call) => {
                let result =
                    std::panic::catch_unwind(AssertUnwindSafe(|| call(context, parameters)))
                        .map_err(|_| panicked(&plugin, &command))?;
                return text(&plugin, &command, result);
            }
        };
        let result = AssertUnwindSafe(future)
            .catch_unwind()
            .await
            .map_err(|_| panicked(&plugin, &command))?;
        text(&plugin, &command, result)
    }

    #[op2]
    #[string]
    pub(crate) fn op_spark_invoke_sync(
        state: &mut OpState,
        #[string] plugin: String,
        #[string] command: String,
        #[serde] parameters: Vec<Json>,
        #[smi] request: i32,
    ) -> Result<String, JsErrorBox> {
        let parameters: Vec<Value> = parameters.into_iter().map(|Json(value)| value).collect();
        let (call, context) = context_for(state, &plugin, &command, request)?;
        let CommandCall::Sync(call) = call else {
            return Err(JsErrorBox::type_error(format!(
                "{plugin}.{command} is asynchronous and cannot be called synchronously"
            )));
        };
        let result = std::panic::catch_unwind(AssertUnwindSafe(|| call(context, parameters)))
            .map_err(|_| panicked(&plugin, &command))?;
        text(&plugin, &command, result)
    }
}
