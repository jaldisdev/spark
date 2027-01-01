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

#![allow(clippy::expect_used, clippy::panic)]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};
use spark_runtime::command::{
    Command, CommandCall, CommandError, Plugin, PluginError, Plugins, Signature,
};
use spark_runtime::{BridgeRequest, PendingResponse, RuntimeSettings, SparkRuntime};

struct Dictionary(HashMap<&'static str, &'static str>);

fn signature(parameters: &[(&str, &str)], returns: &str) -> Signature {
    Signature {
        parameters: parameters
            .iter()
            .map(|(name, kind)| ((*name).to_owned(), (*kind).to_owned()))
            .collect(),
        returns: returns.to_owned(),
    }
}

fn demo() -> Plugin {
    let mut words = HashMap::new();
    words.insert("greeting", "Hallo");
    words.insert("farewell", "Tschüss");
    Plugin::new("demo")
        .state(Dictionary(words))
        .command(Command {
            name: "double",
            call: CommandCall::Sync(Arc::new(|_, parameters| {
                let number = parameters
                    .first()
                    .and_then(Value::as_i64)
                    .ok_or_else(|| CommandError::new("a number is required"))?;
                Ok(json!(number * 2))
            })),
            signature: signature(&[("value", "number")], "number"),
        })
        .command(Command {
            name: "shout",
            call: CommandCall::Sync(Arc::new(|_, parameters| {
                let text = parameters
                    .first()
                    .and_then(Value::as_str)
                    .ok_or_else(|| CommandError::new("a text is required"))?;
                Ok(json!(text.to_uppercase()))
            })),
            signature: signature(&[("text", "string")], "string"),
        })
        .command(Command {
            name: "lookup",
            call: CommandCall::Async(Arc::new(|context, parameters| {
                Box::pin(async move {
                    tokio::task::yield_now().await;
                    let dictionary = context.state::<Dictionary>()?;
                    let keys: Vec<String> =
                        serde_json::from_value(parameters.get(1).cloned().unwrap_or(Value::Null))
                            .map_err(|error| CommandError::new(error.to_string()))?;
                    let found: HashMap<String, &str> = keys
                        .into_iter()
                        .filter_map(|key| dictionary.0.get(key.as_str()).map(|word| (key, *word)))
                        .collect();
                    Ok(json!(found))
                })
            })),
            signature: signature(
                &[("language", "string"), ("keys", "string[]")],
                "Record<string, string>",
            ),
        })
        .command(Command {
            name: "agent",
            call: CommandCall::Async(Arc::new(|context, _| {
                Box::pin(async move {
                    let request = context
                        .request()
                        .ok_or_else(|| CommandError::new("no request"))?;
                    Ok(json!({
                        "agent": request.header("User-Agent"),
                        "session": request.cookie("session"),
                        "url": request.url,
                    }))
                })
            })),
            signature: signature(&[], "{ agent: string | null }"),
        })
        .command(Command {
            name: "refuse",
            call: CommandCall::Async(Arc::new(|_, _| {
                Box::pin(async { Err(CommandError::new("not today")) })
            })),
            signature: signature(&[], "never"),
        })
        .command(Command {
            name: "explode",
            call: CommandCall::Sync(Arc::new(|_, _| panic!("a command bug"))),
            signature: signature(&[], "never"),
        })
}

#[tokio::test]
async fn javascript_calls_rust_commands() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/commands");
    let settings = RuntimeSettings {
        plugins: Plugins::new([demo()]).expect("the plugins are valid"),
        ..RuntimeSettings::default()
    };
    let mut runtime = SparkRuntime::with_bundle(&root, &settings).expect("the runtime must start");
    runtime
        .load_handler(&root.join("index.js"))
        .await
        .expect("the handler must load");

    let PendingResponse { head, mut body } = runtime
        .dispatch(
            BridgeRequest {
                method: "GET".to_owned(),
                url: "http://localhost/commands".to_owned(),
                headers: vec![
                    ("user-agent".to_owned(), "spark-test".to_owned()),
                    ("cookie".to_owned(), "theme=dark; session=abc123".to_owned()),
                ],
                context: None,
            },
            None,
        )
        .expect("dispatch must work");
    let reading = async move {
        let head = head.await.expect("answered").expect("succeeded");
        let mut text = String::new();
        while let Some(chunk) = body.recv().await {
            text.push_str(&String::from_utf8_lossy(&chunk.expect("no body error")));
        }
        (head.status, text)
    };
    let (looped, (status, text)) = tokio::join!(runtime.run_event_loop(), reading);
    looped.expect("the event loop must not fail");
    assert_eq!(status, 200);

    let answer: Value = serde_json::from_str(&text).expect("JSON");
    assert_eq!(answer["doubled"], 42);
    assert_eq!(answer["shouted"], "HELLO");
    assert_eq!(
        answer["looked"],
        json!({ "greeting": "Hallo", "farewell": "Tschüss" })
    );
    assert_eq!(answer["plain"], true, "results are ordinary objects");
    assert_eq!(
        answer["agent"],
        json!({ "agent": "spark-test", "session": "abc123", "url": "http://localhost/commands" })
    );
    assert_eq!(
        answer["refused"],
        json!({ "error": "demo.refuse: not today" })
    );
    assert_eq!(
        answer["exploded"],
        json!({ "error": "demo.explode: the command panicked" })
    );
    let missing = answer["asyncAsSync"]["error"]
        .as_str()
        .expect("an error message");
    assert!(missing.contains("names no registered plugin"), "{missing}");
}

#[test]
fn declarations_describe_every_command() {
    let plugins = Plugins::new([demo()]).expect("the plugins are valid");
    let declarations = plugins.typescript_declarations();
    assert!(declarations.contains("declare module 'spark:plugin/demo' {"));
    assert!(declarations.contains("  export function double(value: number): number;"));
    assert!(declarations.contains(
        "  export function lookup(language: string, keys: string[]): Promise<Record<string, string>>;"
    ));
}

#[test]
fn plugins_are_validated() {
    assert_eq!(
        Plugins::new([Plugin::new("Bad Name")]).err(),
        Some(PluginError::InvalidName("Bad Name".to_owned()))
    );
    assert_eq!(
        Plugins::new([Plugin::new("twice"), Plugin::new("twice")]).err(),
        Some(PluginError::DuplicatePlugin("twice".to_owned()))
    );
    let command = || Command {
        name: "same",
        call: CommandCall::Sync(Arc::new(|_, _| Ok(Value::Null))),
        signature: signature(&[], "null"),
    };
    assert_eq!(
        Plugins::new([Plugin::new("dup").command(command()).command(command())]).err(),
        Some(PluginError::DuplicateCommand {
            plugin: "dup".to_owned(),
            command: "same".to_owned()
        })
    );
}
