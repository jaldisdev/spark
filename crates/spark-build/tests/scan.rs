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

use std::path::Path;

use spark_build::{Handler, scan};

fn write(root: &Path, file: &str, content: &str) {
    let path = root.join(file);
    std::fs::create_dir_all(path.parent().expect("a parent")).expect("a directory");
    std::fs::write(path, content).expect("written");
}

#[test]
fn handlers_are_found_and_registered() {
    let source = tempfile::tempdir().expect("a directory");
    let routes = source.path().join("app");
    write(
        &routes,
        "api/users/[id:int]/route.rs",
        "use spark::route::{Request, RouteContext};\n\
         pub async fn get(request: Request, context: RouteContext) -> &'static str { \"\" }\n\
         pub async fn delete(request: Request) -> &'static str { \"\" }\n\
         fn helper() {}\n",
    );
    write(&routes, "_private/route.rs", "this is not rust");
    write(&routes, "page.tsx", "export default () => null;");

    let files = scan(source.path()).expect("scanned").routes;
    assert_eq!(files.len(), 1);
    let file = files.first().expect("a file");
    assert_eq!(file.path, "api/users/[id:int]/route.rs");
    assert_eq!(
        file.handlers,
        vec![
            Handler {
                function: "get".to_owned(),
                method: "GET",
                with_context: true,
            },
            Handler {
                function: "delete".to_owned(),
                method: "DELETE",
                with_context: false,
            },
        ]
    );

    let generated = scan(source.path()).expect("scanned").source();
    assert!(generated.contains("mod spark_route_0;"), "{generated}");
    assert!(
        generated.contains(
            ".handler(::spark::route::Method::GET, ::spark::route::with_context(spark_route_0::get))"
        ),
        "{generated}"
    );
    assert!(
        generated.contains("\"api/users/[id:int]/route.rs\""),
        "{generated}"
    );
}

#[test]
fn mistakes_are_reported_with_the_file() {
    let cases = [
        (
            "pub async fn GET(request: Request) {}",
            "name the GET handler `get`",
        ),
        ("async fn get(request: Request) {}", "must be `pub`"),
        ("pub fn get(request: Request) {}", "must be an `async fn`"),
        (
            "pub async fn get() {}",
            "a handler takes the request, and optionally a RouteContext",
        ),
        ("pub fn helper() {}", "no handlers"),
        ("pub async fn get(", "a/route.rs"),
    ];
    for (content, expected) in cases {
        let source = tempfile::tempdir().expect("a directory");
        write(source.path(), "app/a/route.rs", content);
        let error = scan(source.path())
            .expect_err("the file must be refused")
            .to_string();
        assert!(error.contains(expected), "{content}: {error}");
        assert!(error.starts_with("a/route.rs"), "{content}: {error}");
    }
}

#[test]
fn a_project_without_native_files_has_none() {
    let source = tempfile::tempdir().expect("a directory");
    assert_eq!(
        scan(source.path()).expect("scanned"),
        spark_build::Project::default()
    );
}

#[test]
fn middleware_and_commands_are_registered() {
    let source = tempfile::tempdir().expect("a directory");
    write(
        source.path(),
        "middleware.rs",
        "pub const MATCHER: &[&str] = &[\"/api/[[...rest]]\"];\n\
         pub async fn middleware(request: Request, next: Next) -> Response { next.run(request).await }\n",
    );
    write(
        source.path(),
        "app/(admin)/middleware.rs",
        "pub async fn middleware(request: Request, context: RouteContext, next: Next) -> Response { next.run(request).await }\n",
    );
    write(
        source.path(),
        "commands/greetings.rs",
        "#[spark::command]\npub fn hello(name: String) -> String { name }\n\
         #[spark::command(returns = \"string\")]\npub async fn later() -> String { String::new() }\n\
         fn helper() {}\n",
    );

    let project = scan(source.path()).expect("scanned");
    let generated = project.source();
    for expected in [
        ".global_middleware(::spark::route::middleware_without_context(spark_global_middleware::middleware), Some(spark_global_middleware::MATCHER))",
        ".middleware(\"(admin)/middleware.rs\", ::spark::route::middleware_with_context(spark_middleware_0::middleware))",
        ".commands(::spark::command::Plugin::native(\"greetings\").commands(::spark::commands![spark_commands_0::hello, spark_commands_0::later]))",
    ] {
        assert!(generated.contains(expected), "{expected}\n{generated}");
    }
}

#[test]
fn middleware_and_command_mistakes_are_reported() {
    let cases = [
        (
            "app/a/middleware.rs",
            "pub const MATCHER: &[&str] = &[];\npub async fn middleware(request: Request, next: Next) {}",
            "only src/middleware.rs takes a MATCHER",
        ),
        (
            "middleware.rs",
            "pub async fn handle(request: Request, next: Next) {}",
            "export the middleware as `pub async fn middleware",
        ),
        (
            "middleware.rs",
            "pub async fn middleware(request: Request) {}",
            "takes 1 arguments",
        ),
        (
            "commands/Greetings.rs",
            "#[spark::command]\npub fn hello() {}",
            "name command files with lowercase letters",
        ),
        (
            "commands/greetings.rs",
            "#[spark::command]\nfn hello() {}",
            "the command `hello` must be `pub`",
        ),
        ("commands/greetings.rs", "pub fn hello() {}", "no commands"),
    ];
    for (file, content, expected) in cases {
        let source = tempfile::tempdir().expect("a directory");
        write(source.path(), file, content);
        let error = scan(source.path())
            .expect_err("the file must be refused")
            .to_string();
        assert!(error.contains(expected), "{file}: {error}");
    }
}

#[test]
fn routes_declared_in_code_replace_the_app_directory() {
    let source = tempfile::tempdir().expect("a directory");
    write(
        source.path(),
        "app/api/route.rs",
        "pub async fn get(request: spark::route::Request) -> &'static str { \"\" }\n",
    );
    assert_eq!(scan(source.path()).expect("scanned").routes.len(), 1);
    for declaration in ["routes.ts", "routes/index.ts"] {
        let declared = tempfile::tempdir().expect("a directory");
        write(
            declared.path(),
            "app/api/route.rs",
            "pub async fn get(request: spark::route::Request) -> &'static str { \"\" }\n",
        );
        write(declared.path(), declaration, "export default [];");
        assert!(
            scan(declared.path()).expect("scanned").routes.is_empty(),
            "{declaration}"
        );
    }
}
