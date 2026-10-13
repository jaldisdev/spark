# Spark

A React Server Components framework with its server compiled in.

Spark runs the hot path in Rust: HTTP/1.1, HTTP/2 and HTTP/3, routing,
redirects and rewrites, caching and a pool of embedded V8 isolates that render
React Server Components. Everyday development is TypeScript and React, built
with Vite. When an application needs native code, it adds `route.rs` handlers,
Rust middleware and commands that server components call directly.

```tsx
// src/routes/blog/[id:int]/page.tsx
import type { PageProps } from '@jaldis/spark/routes';

export default async function Post({ params }: PageProps<'/blog/[id:int]'>) {
  const { id } = await params; // a number: [id:int] converted it
  const post = await fetch(`https://api.example.com/posts/${String(id)}`, {
    spark: { revalidate: 60, tags: ['posts'] },
  }).then((response) => response.json());
  return <h1>{post.title}</h1>;
}
```

```rust
// src/routes/api/health/route.rs: answered in Rust, without entering V8
use spark::route::{Json, Request};

pub async fn get(_request: Request) -> Json<&'static str> {
    Json("ok")
}
```

```sh
pnpm create @jaldis/spark my-app
cd my-app
pnpm install
pnpm dev
```

Spark is in development and not yet released.

## Documentation

- [Overview](docs/overview.md)
- [Routing](docs/routing.md) · [Rendering](docs/rendering.md) ·
  [Navigation](docs/navigation.md) · [Errors](docs/errors.md)
- [Actions](docs/actions.md) · [Configuration](docs/configuration.md) ·
  [Middleware](docs/middleware.md) · [Data](docs/data.md)
- [Native code](docs/native.md) · [CLI](docs/cli.md) ·
  [Testing](docs/testing.md) · [Deployment](docs/deployment.md) ·
  [Observability](docs/observability.md)

[`examples/showcase`](examples/showcase) uses every feature, and its
Playwright suite shows them working.

## Packages

|                                                                    |                                                                       |
| ------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `@jaldis/spark`                                                    | The framework: Vite plugin, runtime, components, the `spark` command. |
| `@jaldis/create-spark`                                             | `pnpm create @jaldis/spark`: a new application.                       |
| `spark-framework`                                                  | The server, as a Rust crate, for applications with native code.       |
| `spark-build`                                                      | The build script support for native code.                             |
| `spark-kv`                                                         | The key-value store (Redis or memory).                                |
| `spark-transport`, `spark-runtime`, `spark-router`, `spark-macros` | The parts `spark-framework` is made of.                               |

## Contributing

You need Rust (stable), Node 24 and pnpm.

```sh
pnpm install
pnpm --filter @jaldis/spark build
cargo test --workspace
pnpm test
pnpm lint && pnpm typecheck
```

The end-to-end suite builds the showcase and runs it in Chromium:

```sh
pnpm --filter @jaldis/spark-showcase build
pnpm --filter @jaldis/spark-showcase test:e2e
```

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE))
- MIT license ([LICENSE-MIT](LICENSE-MIT))

at your option.
