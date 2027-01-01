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

//! The store for server JavaScript, as `spark:plugin/kv`. Values cross as
//! text; `@jaldis/spark/kv` encodes them as JSON on top.

use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use serde_json::Value;
use spark_runtime::command::{
    Command, CommandCall, CommandContext, CommandError, CommandFuture, Plugin, Signature,
};

use crate::Kv;

fn text(parameters: &[Value], index: usize, name: &str) -> Result<String, CommandError> {
    match parameters.get(index) {
        Some(Value::String(value)) => Ok(value.clone()),
        _ => Err(CommandError::new(format!(
            "argument '{name}' must be a string"
        ))),
    }
}

fn store(context: &CommandContext) -> Result<Kv, CommandError> {
    context.state::<Kv>().map(|kv| (*kv).clone())
}

fn asynchronous(
    call: impl Fn(Kv, Vec<Value>) -> CommandFuture + Send + Sync + 'static,
) -> CommandCall {
    CommandCall::Async(Arc::new(move |context, parameters| match store(&context) {
        Ok(kv) => call(kv, parameters),
        Err(error) => Box::pin(async move { Err(error) }),
    }))
}

fn signature(parameters: &[(&str, &str)], returns: &str) -> Signature {
    Signature {
        parameters: parameters
            .iter()
            .map(|(name, kind)| ((*name).to_owned(), (*kind).to_owned()))
            .collect(),
        returns: returns.to_owned(),
    }
}

/// The plugin that gives server JavaScript the store.
pub fn plugin(kv: Kv) -> Plugin {
    let get = Command {
        name: "get",
        call: asynchronous(|kv, parameters| {
            Box::pin(async move {
                let key = text(&parameters, 0, "key")?;
                let Some(value) = kv
                    .get(&key)
                    .await
                    .map_err(|error| CommandError::new(error.to_string()))?
                else {
                    return Ok(Value::Null);
                };
                let value = String::from_utf8(value.to_vec())
                    .map_err(|_| CommandError::new(format!("the value of {key:?} is not text")))?;
                Ok(Value::String(value))
            })
        }),
        signature: signature(&[("key", "string")], "string | null"),
    };
    let set = Command {
        name: "set",
        call: asynchronous(|kv, parameters| {
            Box::pin(async move {
                let key = text(&parameters, 0, "key")?;
                let value = text(&parameters, 1, "value")?;
                let ttl = match parameters.get(2) {
                    None | Some(Value::Null) => None,
                    Some(Value::Number(seconds)) => match seconds.as_f64() {
                        Some(seconds) if seconds.is_finite() && seconds >= 0.0 => {
                            Some(Duration::from_secs_f64(seconds))
                        }
                        _ => {
                            return Err(CommandError::new(
                                "argument 'ttl' must be a number of seconds, zero or more",
                            ));
                        }
                    },
                    Some(_) => {
                        return Err(CommandError::new(
                            "argument 'ttl' must be a number of seconds",
                        ));
                    }
                };
                kv.set(&key, Bytes::from(value), ttl)
                    .await
                    .map_err(|error| CommandError::new(error.to_string()))?;
                Ok(Value::Null)
            })
        }),
        signature: signature(
            &[
                ("key", "string"),
                ("value", "string"),
                ("ttl", "number | null"),
            ],
            "void",
        ),
    };
    let delete = Command {
        name: "delete",
        call: asynchronous(|kv, parameters| {
            Box::pin(async move {
                let key = text(&parameters, 0, "key")?;
                let removed = kv
                    .delete(&key)
                    .await
                    .map_err(|error| CommandError::new(error.to_string()))?;
                Ok(Value::Bool(removed))
            })
        }),
        signature: signature(&[("key", "string")], "boolean"),
    };
    Plugin::new("kv").state(kv).commands([get, set, delete])
}
