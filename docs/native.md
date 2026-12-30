# Native code

An application can add Rust: route handlers, middleware, and commands that
server components call. They are compiled into the application's own server
binary, run on the server's async runtime beside HTTP and routing, and never
enter V8.

Applications without Rust need no Rust toolchain: they use the prebuilt
`spark` binary, published for macOS on Apple silicon and for Linux (x64 and
arm64, with glibc). Elsewhere, such as on Intel Macs, an application builds its
own server as described below, or points `SPARK_BINARY` at one.

## Setting up

```
my-app/
├─ Cargo.toml
├─ build.rs
└─ src/
   ├─ main.rs
   ├─ middleware.rs              # optional: global Rust middleware
   ├─ commands/text.rs           # optional: spark:native/text
   └─ app/
      └─ api/stats/route.rs
```

Global middleware can also choose the route tree a request is answered from
(`spark::hosts::answer_with`), for hosts only known at runtime; see
[routing](routing.md#hosts-no-configuration-can-list).

`route.rs` and directory `middleware.rs` files live in `src/app`, so an
application declaring its routes in code (`src/routes.ts`) has none.

```toml
# Cargo.toml
[package]
name = "my-app"
version = "0.1.0"
edition = "2024"
publish = false

[dependencies]
spark-framework = "0.1"
serde = { version = "1", features = ["derive"] }

[build-dependencies]
spark-build = "0.1"
```

```rust
// build.rs
fn main() {
    spark_build::main();
}
```

```rust
// src/main.rs
spark::include_native!();

fn main() -> std::process::ExitCode {
    spark::cli::run(|builder| builder.native(native()))
}
```

The application's binary is the `spark` command with its native code added:
`spark build` compiles it into the release, `spark start` runs it, and
`spark dev` rebuilds and restarts it when a `.rs` file changes. Mistakes in
the conventions below fail the build with a message naming the file.

## Route handlers

`route.rs` answers a URL, with one lowercase `pub async fn` per method:

```rust
// src/app/api/users/[id:int]/route.rs
use spark::route::{Error, Json, Request, Result, RouteContext, StatusCode};

#[derive(serde::Deserialize)]
pub struct Params {
    id: i64,
}

#[derive(serde::Serialize)]
pub struct User {
    id: i64,
    name: String,
}

pub async fn get(_request: Request, context: RouteContext<Params>) -> Result<Json<User>> {
    let stored = context.kv().get(&format!("user:{}", context.params.id)).await?;
    let Some(name) = stored else {
        return Err(Error::new(StatusCode::NOT_FOUND, "no such user"));
    };
    Ok(Json(User { id: context.params.id, name: String::from_utf8_lossy(&name).into_owned() }))
}

pub async fn delete(_request: Request, context: RouteContext<Params>) -> Result<StatusCode> {
    context.kv().delete(&format!("user:{}", context.params.id)).await?;
    context.revalidate_tag("users").await?;
    Ok(StatusCode::NO_CONTENT)
}
```

- Handlers are `get`, `post`, `put`, `patch`, `delete`, `head` and `options`;
  each takes the request, and optionally a `RouteContext`.
- `RouteContext<P>` deserializes the route's parameters into `P`, already
  converted (`[id:int]` is a number, a catch-all a list). Without a type,
  `context.params.get::<T>("id")` reads one.
- The context also gives `state::<T>()` (application state), `kv()`,
  `revalidate_tag`, `revalidate_path`, and `dimension(name)` for the
  [request dimensions](middleware.md#request-dimensions) middleware set.
- Handlers return anything `IntoResponse`: `Response`, `String`, `&str`,
  `Bytes`, `StatusCode`, `()`, `(StatusCode, T)`, `Json<T>`, `Redirect`, and
  `Result` of those.
- `?` turns any error into a 500 whose cause is logged but not sent;
  `Error::new(status, message)` sends its message.
- `HEAD` falls back to `get`, `OPTIONS` answers with `Allow`, other methods
  get 405.
- A handler that panics answers 500; the server keeps running.
- `request.into_body().collect().await` reads the body.

Native routes are part of the same route tree as the JavaScript ones: they
match and are ordered by the same rules, and redirects, rewrites and Rust
middleware apply to them.

### Cookies

```rust
use spark::route::{Cookie, Request, Result, SameSite, cookie, set_cookie};
use std::time::Duration;

pub async fn post(mut request: Request) -> Result<&'static str> {
    let theme = cookie(&request, "theme"); // Option<String>, decoded
    set_cookie(
        &mut request,
        Cookie::new("seen", "yes")
            .max_age(Duration::from_secs(86_400))
            .http_only(true)
            .secure(true)
            .same_site(SameSite::Lax),
    )?;
    Ok("ok")
}
```

`cookie(&request, name)` and `cookies(&request)` read what the request
carries, decoded. `set_cookie(&mut request, cookie)` works in handlers and
middleware alike: the cookie goes out with the response, whatever answers
it, and everything that handles the request after the call sees it among
the request's cookies, `cookies()` in server components included.
`Cookie::removal(name)` removes one, for the browser and for the rest of
the request. Values are encoded and decoded as `cookies()` in JavaScript
does them, and when the application sets a cookie of the same name too,
its own goes out last, so the browser keeps it. A cookie is for the whole
site (`Path=/`) unless `.path()` says otherwise.

### Links to other routes

`context.url_for(pattern, params)` gives the URL of another route, from the
pattern `href()` takes in JavaScript:

```rust
let location = context.url_for("/users/[id:int]", serde_json::json!({ "id": 42 }))?;
// "/users/42", under the base path if there is one
```

The parameters are a struct or a map, a catch-all's value a list. It fails
unless that route answers the URL in this request's route tree, so a
misspelt pattern, a missing or unknown parameter, a value the converter
does not take, or a route that shadows it are errors, not broken links.
Middleware calls `spark::route::url_for(&request, pattern, params)`.

### Blocking the executor

Handlers and middleware run on the server's worker threads, shared by every
request. Code that blocks one (`std::thread::sleep`, synchronous file or
network access, a long computation) delays every request scheduled on it.
`spark dev` warns when one poll of a native route handler or middleware
holds its thread for more than 100 ms, naming the file:

```
WARN file=api/report/route.rs GET milliseconds=412: native code held a worker thread for 412 ms without yielding, …
```

Move such work into `tokio::task::spawn_blocking`. A middleware is not
blamed for what comes after it in `next.run`. In production, the warning
is off unless `SparkBuilder::warn_blocking(threshold)` turns it on.
Commands are not watched.

## Middleware

`src/middleware.rs` wraps every request, outside all JavaScript middleware:

```rust
use spark::route::{Next, Request, Response, header};

/// Optional: without it, every request.
pub const MATCHER: &[&str] = &["/api/[[...rest]]"];

pub async fn middleware(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert("x-served-by", header::HeaderValue::from_static("spark"));
    response
}
```

A `middleware.rs` in a route directory wraps the routes at and below it,
JavaScript and Rust alike, and may take a `RouteContext` with the route's
parameters: `middleware(request, context, next)`.

Middleware reads the [application state](#application-state) with
`spark::route::state::<T>(&request)` and the key-value store with
`spark::route::kv(&request)`, and sets [cookies](#cookies) for the response
and the rest of the request with `spark::route::set_cookie(&mut request, …)`. `spark::route::rewrite(&mut request, "/d/42")`
answers the request as if it had asked for another path, while the browser
keeps its URL, as a configured rewrite does: for decisions a URL pattern
cannot make, such as one that depends on what an id names.

Middleware sets [request dimensions](middleware.md#request-dimensions) with
`spark::dimensions::set(&mut request, name, value)` and reads those set so far
with `spark::dimensions::of(&request)`. It hands other values to the
application as [request attributes](middleware.md#request-attributes) with
`spark::attributes::set(&mut request, name, value)`. A directory holds either a
`middleware.ts` or a `middleware.rs`.

## Commands

Each `src/commands/<name>.rs` becomes a module server JavaScript imports from
`spark:native/<name>`:

```rust
// src/commands/text.rs
use spark::command::CommandContext;

#[spark::command]
pub fn shout(text: String) -> String {
    format!("{}!", text.to_uppercase())
}

#[spark::command]
pub async fn greeting(context: CommandContext) -> Result<String, std::io::Error> {
    let name = context.request().and_then(|request| request.cookie("name")).unwrap_or("you");
    Ok(format!("Hello, {name}"))
}
```

```tsx
import { greeting, shout } from 'spark:native/text';

export default async function Page() {
  return (
    <h1>
      {shout('hello')} · {await greeting()}
    </h1>
  );
}
```

Arguments and results cross as JSON. Synchronous commands return their value,
asynchronous ones a promise. A `CommandContext` parameter is filled in by the
server: the calling request and the application state. The build writes the
TypeScript declarations to `.build/types/native.d.ts`.

Importing `spark:` modules from client components is a build error.

## Application state

```rust
spark::cli::run(|builder| builder.native(native()).state(Catalog::open("catalog.db")))
```

Handlers read it with `context.state::<Catalog>()`, commands with
`context.state::<Catalog>()` on their `CommandContext`.

## Plugins

Reusable Rust published as a crate offers commands as a plugin, imported from
`spark:plugin/<name>`:

```rust
use spark::command::Plugin;

pub fn plugin() -> Plugin {
    Plugin::new("localization").commands(spark::commands![lookup, tree]).state(Store::open())
}

// main.rs
spark::cli::run(|builder| builder.native(native()).plugin(localization::plugin()))
```

## Image backends

`builder.images(backend)` replaces the backend that resizes images for
`<Image>`; see [images](images.md#backends).

## Without the CLI

`spark::Spark::builder()` builds a server directly: `.server(…)`,
`.bundle(…)`, `.client_assets(…)`, `.native(…)`, `.route(…)` for handlers
registered in code, `.middleware(…)`, `.converter(…)`, `.kv(…)`, `.plugin(…)`,
`.state(…)`, then `.serve().await`.
