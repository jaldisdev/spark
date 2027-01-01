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

#![allow(clippy::expect_used)]

use std::path::PathBuf;

use serde_json::{Value, json};
use spark::Spark;
use spark::command::{CommandContext, Plugin};
use spark::transport::config::{BindAddress, HttpVersion, ServerConfig};

struct Greeting(&'static str);

#[derive(Debug, thiserror::Error)]
#[error("a name is required")]
struct NoName;

#[spark::command]
async fn greet(context: CommandContext, name: Option<String>) -> Result<String, NoName> {
    let greeting = context.state::<Greeting>().map_err(|_| NoName)?;
    let name = name.ok_or(NoName)?;
    Ok(format!("{}, {name}!", greeting.0))
}

#[spark::command]
fn shout(text: String, repeat: Option<usize>) -> String {
    text.to_uppercase().repeat(repeat.unwrap_or(1))
}

#[spark::command(returns = "{ commands: number }")]
async fn summary() -> Value {
    json!({ "commands": 3 })
}

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/commands")
}

#[tokio::test]
async fn commands_declared_with_the_macro_are_callable_from_the_page() {
    let declarations =
        std::env::temp_dir().join(format!("spark-declarations-{}.d.ts", std::process::id()));
    let server = Spark::builder()
        .server(ServerConfig {
            bind: BindAddress::tcp("127.0.0.1", 0),
            http: HttpVersion::Http1,
            ..ServerConfig::default()
        })
        .bundle(fixture(), fixture().join("index.js"))
        .plugin(
            Plugin::new("greeter")
                .state(Greeting("Hello"))
                .commands(spark::commands![greet, shout, summary]),
        )
        .write_declarations(&declarations)
        .isolates(1)
        .start()
        .await
        .expect("the server must start");
    let address = *server.addresses().first().expect("an address");

    let body = fetch(&format!("http://{address}/?name=Ada")).await;
    let answer: Value = serde_json::from_str(&body).expect("JSON");
    assert_eq!(
        answer,
        json!({ "greeting": "Hello, Ada!", "loud": "HELLOHELLOHELLO", "quiet": "HELLO", "summary": { "commands": 3 } })
    );

    let written = std::fs::read_to_string(&declarations).expect("the declarations were written");
    std::fs::remove_file(&declarations).expect("cleanup");
    assert!(
        written.contains("export function greet(name: string | null): Promise<string>;"),
        "{written}"
    );
    assert!(
        written.contains("export function shout(text: string, repeat: number | null): string;"),
        "{written}"
    );
    assert!(
        written.contains("export function summary(): Promise<{ commands: number }>;"),
        "{written}"
    );

    server.shutdown().await.expect("the server must stop");
}

async fn fetch(url: &str) -> String {
    // A plain HTTP/1.1 GET keeps the test free of a client's TLS setup.
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let parsed: http::Uri = url.parse().expect("a URL");
    let authority = parsed.authority().expect("an authority").to_string();
    let mut stream = tokio::net::TcpStream::connect(&authority)
        .await
        .expect("connects");
    let path = parsed.path_and_query().map_or("/", |path| path.as_str());
    stream
        .write_all(
            format!("GET {path} HTTP/1.1\r\nhost: {authority}\r\nconnection: close\r\n\r\n")
                .as_bytes(),
        )
        .await
        .expect("writes");
    let mut response = Vec::new();
    stream.read_to_end(&mut response).await.expect("reads");
    let text = String::from_utf8(response).expect("UTF-8");
    let (_, body) = text.split_once("\r\n\r\n").expect("a body");
    decode_chunked(body)
}

fn decode_chunked(body: &str) -> String {
    let mut decoded = String::new();
    let mut rest = body;
    while let Some((size, tail)) = rest.split_once("\r\n") {
        let size = usize::from_str_radix(size.trim(), 16).expect("a chunk size");
        if size == 0 {
            break;
        }
        decoded.push_str(tail.get(..size).expect("a whole chunk"));
        rest = tail.get(size + 2..).unwrap_or("");
    }
    decoded
}
