# Benchmarks

Spark serving a set of typical pages, built and run in production mode.

## The pages

`app/` holds the pages; `run.ts` copies them into `spark/src/app` before
building:

| Path        |                                                                                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`         | A small page (heading, paragraph, twenty list items), prerendered at build time.                                                                                      |
| `/dynamic`  | The same page, rendered on every request.                                                                                                                             |
| `/list`     | A table of 1,000 rows, rendered on every request: server rendering under CPU load.                                                                                    |
| `/stream`   | A shell, then a list behind `<Suspense>` that resolves after 100 ms.                                                                                                  |
| `/cards`    | A shell, then ten cards behind their own `<Suspense>`, each fetching its data over HTTP from `delay-server.ts`: five after 100 ms, three after 500 ms, two after 1 s. |
| `/api/json` | A `route.ts` answering a small JSON object.                                                                                                                           |

Every page sits in the same root layout, with one client component (a
counter) to hydrate.

## What is measured

- **Throughput and latency under load:** `wrk` with 4 threads and 50
  connections for 20 s per page, after 5 s of warm-up. Average and 99th
  percentile latency, and errors (non-2xx answers and timeouts).
- **Single request:** `wrk` with one connection for 10 s: the time one request
  takes when nothing else is happening.
- **Headers, first byte, first content, last byte:** the median of 200
  sequential requests (20 for `/cards`), read as a stream. _First content_ is
  when the first streamed part (the list, the first card) arrives: what a
  visitor sees first beyond the shell. The first byte alone can be sent
  before anything is rendered; it says little on its own.
- **Memory:** the server's memory at rest, its peak while under load (sampled
  every 2 s), and 3 s after the last load. On macOS this is the physical
  footprint: resident size there still counts memory a process has already
  given back until the system reclaims it.
- **Startup:** from starting the server until it answers the first request.
- **First-load JavaScript:** the scripts the HTML of `/` loads, gzipped.
- **Build time:** the median of three builds from a clean output directory.

Spark is measured twice: with its default of one V8 isolate per core, and with
a single isolate, which shows what one core does on its own.

## Running them

```sh
pnpm install
node benchmarks/run.ts
node benchmarks/run.ts --quick  # shorter runs
```

`wrk` must be installed. The results are printed and written to
`benchmarks/results/`.

## Caveats

- The load generator runs on the same machine as the server, and takes CPU
  from it. Absolute numbers depend on the machine; the ratios are the point.
- `/` is prerendered because it says `export const prerender = true`.
  `/dynamic` is the same page rendered per request.
- Memory 3 s after load counts what the C allocator has freed but not yet
  handed back to the system; macOS takes it back when it gets round to it, so
  the figure varies a lot between runs. Live allocations at that point are
  far smaller (about 21 MB besides the V8 heaps in one check).
- The streaming pages' throughput is bounded by their delays: 50 connections
  can complete at most 500 requests per second of `/stream`, and 50 of
  `/cards`.
