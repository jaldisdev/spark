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

#![allow(clippy::expect_used)]

use std::path::Path;

use spark_build::{Handler, scan, source};

fn write(root: &Path, file: &str, content: &str) {
    let path = root.join(file);
    std::fs::create_dir_all(path.parent().expect("a parent")).expect("a directory");
    std::fs::write(path, content).expect("written");
}

#[test]
fn handlers_are_found_and_registered() {
    let routes = tempfile::tempdir().expect("a directory");
    write(
        routes.path(),
        "api/users/[id:int]/route.rs",
        "use spark::route::{Request, RouteContext};\n\
         pub async fn get(request: Request, context: RouteContext) -> &'static str { \"\" }\n\
         pub async fn delete(request: Request) -> &'static str { \"\" }\n\
         fn helper() {}\n",
    );
    write(routes.path(), "_private/route.rs", "this is not rust");
    write(routes.path(), "page.tsx", "export default () => null;");

    let files = scan(routes.path()).expect("scanned");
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

    let generated = source(&files);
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
        let routes = tempfile::tempdir().expect("a directory");
        write(routes.path(), "a/route.rs", content);
        let error = scan(routes.path())
            .expect_err("the file must be refused")
            .to_string();
        assert!(error.contains(expected), "{content}: {error}");
        assert!(error.starts_with("a/route.rs"), "{content}: {error}");
    }
}

#[test]
fn a_missing_routes_directory_has_no_routes() {
    let routes = tempfile::tempdir().expect("a directory");
    assert!(
        scan(&routes.path().join("missing"))
            .expect("scanned")
            .is_empty()
    );
}
