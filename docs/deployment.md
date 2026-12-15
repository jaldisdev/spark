# Deployment

A release is a directory: `spark build` writes it, `spark start` serves it.
What a server needs is `.build/` (or just its current release) and, for
applications without native code, the `spark` binary of `@jaldis/spark`.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start --host 0.0.0.0 --port 8080
```

## Releases on one machine

Each build is a release of its own; `.build/production` points at the
current one and is switched atomically once a build is complete and valid. A
running server keeps the release it started with: its pages, its hashed
assets, and the bundle a replaced isolate loads. Restart the server to serve
the new release; the five newest releases stay on disk for that.

Each build is identified by a digest of its browser code, so instances that
built the same code separately agree. A page loaded from one build that
navigates or calls an action on a server with another is loaded anew rather
than mixing the two builds' code.

## Containers

Build inside an image of the target platform: the server links V8, which
makes cross-compiling impractical. A typical multi-stage build installs
dependencies, runs `pnpm build`, and copies the release into a small runtime
image:

```dockerfile
FROM node:24-bookworm AS build
RUN corepack enable
# With native code: install a Rust toolchain here as well.
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build

FROM debian:bookworm-slim
WORKDIR /app
# The current release, followed through the `production` link.
COPY --from=build /app/.build/production/ /app/.build/production/
# This is the application's own binary; without native code, copy the
# prebuilt one from node_modules instead.
CMD ["/app/.build/production/server", "start", "--host", "0.0.0.0"]
```

## Clusters

Instances of the same application share data through a key-value store:

```sh
SPARK_KV_URL=redis://cache.internal:6379 spark start
```

With it, the `fetch` cache can be shared (`fetchCache.store: 'kv'`), and
`revalidateTag` / `revalidatePath` reach every instance. `kv.prefix` keeps
applications on one Redis server apart. Without it, each instance caches for
itself.

Resized images are kept on each instance's disk, in `.build/cache/images`,
up to `images.maxCacheBytes`; instances resize independently, and a volume
there keeps them across deployments.

## HTTPS and HTTP/3

```sh
spark start --tls cert.pem key.pem
```

terminates TLS and offers HTTP/2 and HTTP/3 (over QUIC, advertised with
`Alt-Svc`). Without `--tls`, the server speaks HTTP/1.1 and cleartext HTTP/2,
for running behind a proxy or load balancer.

## Shutting down

On `SIGTERM` or `SIGINT` the server stops accepting connections, lets the
requests in progress finish, and exits.

## Sizing

One isolate per CPU is the default (`--isolates`). Each isolate handles many
requests at once while they wait for I/O; the count matters for rendering
work. An isolate that blocks for too long, or runs out of memory, is replaced
without stopping the server.

An isolate busy with JavaScript almost all the time (more than 90% of the
last 25 ms) takes on no more than a few requests; the others wait in Rust,
first come first served, and go to the first isolate with room. Many renders
sharing a saturated isolate only make each of them slower and keep all their
memory alive together. Isolates with time to spare, because their requests
wait for `fetch` or timers, take everything.

An isolate that has had nothing to do for a second after a burst collects its
garbage in full and gives the memory back, so a server returns to its resting
size between bursts. Fewer isolates use less memory under load; each takes
what its concurrent renders need.

`SPARK_V8_FLAGS` passes flags to V8, such as
`SPARK_V8_FLAGS="--max-semi-space-size=8"` for a smaller young generation:
less memory, at some cost in throughput.
