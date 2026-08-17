# Spark

A React Server Components framework with its server compiled in.

Spark runs the hot path in Rust: HTTP/1.1, HTTP/2 and HTTP/3, routing,
redirects and rewrites, caching and a pool of embedded V8 isolates that render
React Server Components. Everyday development is TypeScript and React, built
with Vite. When an application needs native code, it adds `route.rs` handlers,
Rust middleware and commands that server components call directly.

Spark is in early development and not yet usable.

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE))
- MIT license ([LICENSE-MIT](LICENSE-MIT))

at your option.
