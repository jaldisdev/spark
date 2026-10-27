# Observability

## Logs

The server logs with `tracing`, to standard error. Every request runs in a
span:

```
ERROR request{method=GET path="/checkout" route="/checkout" status=500 trace_id="4bf92f…"}: spark::dispatch: the request handler failed: …
```

| Field            |                                                                                        |
| ---------------- | -------------------------------------------------------------------------------------- |
| `method`, `path` | The request.                                                                           |
| `route`          | The route pattern that answered, such as `/blog/[id:int]`.                             |
| `status`         | The response status.                                                                   |
| `trace_id`       | From an incoming W3C `traceparent` header, to find the request in a distributed trace. |

Inside it, `render` (the isolate) and `native` (a `route.rs` handler) spans
mark where time went, at `debug` level. Output from `console` in server
JavaScript goes to the server's output as is.

Server errors are logged with their stack; production responses never
include them.

## Metrics

```sh
spark start --metrics 127.0.0.1:9464
```

serves Prometheus metrics at `/metrics` on that address, apart from the
application's port.

| Metric                                                     | Labels                      |                                                                     |
| ---------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------- |
| `spark_http_requests_total`                                | `route`, `method`, `status` | Requests answered; `status` is the class (`2xx`, `5xx`, …).         |
| `spark_http_request_duration_seconds`                      | `route`, `method`           | Time to answer.                                                     |
| `spark_http_requests_in_flight`                            |                             | Requests in progress.                                               |
| `spark_render_seconds`                                     | `route`                     | Time from handing a request to an isolate until its response head.  |
| `spark_isolates`                                           |                             | Isolates serving requests.                                          |
| `spark_isolate_requests_in_flight`                         |                             | Requests the isolates handle right now.                             |
| `spark_isolate_replacements_total`                         |                             | Isolates replaced after blocking too long or running out of memory. |
| `spark_fetch_cache_lookups_total`                          | `result`                    | Data cache lookups: `fresh`, `stale`, `miss`, `bypass`.             |
| `spark_fetch_cache_memory_bytes`                           |                             | Bodies the in-memory data cache holds.                              |
| `spark_image_requests_total`                               | `result`                    | Image endpoint requests: `hit`, `miss`, `passthrough`, `error`.     |
| `spark_image_transform_seconds`                            |                             | Time the image backend took per resize.                             |
| `spark_image_cache_bytes`                                  |                             | Disk space the resized images take.                                 |
| `spark_connections_total`, `spark_connections_active`      | `transport`                 | Connections by protocol.                                            |
| `spark_server_start_time_seconds`, `spark_server_draining` |                             | Lifecycle.                                                          |

`route` is always a pattern (`/blog/[id:int]`), `static` for files, `image`
for the image endpoint,
`redirect` for configured redirects, or `unmatched`, so each route is one
series however many URLs it answers.
