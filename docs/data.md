# Data

## `fetch`

Server code uses the standard `fetch`. Spark adds three layers on top.

| Layer                   | What it does                                                                                    | Scope                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Request memoization     | Identical `GET` and `HEAD` fetches during one request run once; every caller gets its own copy. | One request                                           |
| In-flight deduplication | Concurrent identical cacheable fetches share one upstream request.                              | All isolates of a server                              |
| Data cache              | Keeps responses for later requests, with expiry and tags.                                       | One server, or every server sharing a key-value store |

Memoization is always on. The data cache applies only to fetches that ask for
it:

```ts
await fetch(url, { spark: { revalidate: 300, tags: ['catalog'] } }); // fresh for 5 minutes
await fetch(url, { cache: 'force-cache' }); // kept until invalidated
await fetch(url, { spark: { revalidate: false, store: 'kv' } }); // kept, in the shared store
await fetch(url, { cache: 'no-store' }); // never cached
```

| `spark` option |                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------- |
| `revalidate`   | Seconds the response stays fresh; `false` keeps it until invalidated; `0` does not cache. |
| `tags`         | Tags for `revalidateTag`.                                                                 |
| `store`        | `memory` or `kv`; defaults to `fetchCache.store` in `spark.config.ts`.                    |
| `shared`       | Cache even though the request carries `Authorization` or `Cookie`.                        |

Only `GET` and `HEAD` requests are cached, and only successful responses
without `Cache-Control: no-store` or `private`. Requests with `Authorization`
or `Cookie` are not cached unless marked `shared`, because their responses are
usually personal. A response is identified by method, URL, `Accept`,
`Accept-Language` and the request's
[dimensions](middleware.md#request-dimensions). Responses over 2 MiB are fetched but not kept.

When a response expires, the next request still gets it while one request,
across all isolates, fetches a new one in the background. While a response is
missing, concurrent requests for it wait for one upstream fetch.

If the cache cannot be reached, the fetch goes to the network and the error is
logged. In `spark dev` the data cache is off.

## Revalidation

```ts
import { revalidatePath, revalidateTag } from '@jaldis/spark/cache';

await revalidateTag('catalog'); // everything fetched with the tag
await revalidatePath('/blog/42'); // everything fetched while rendering this page
await revalidatePath('/blog', 'layout'); // … and every page at and below /blog
```

Invalidated data is not served again: the next request fetches it. With a
shared store, an invalidation on one server reaches all of them. Data fetched
while an invalidation was happening is stored as already stale.

Call these from server actions, route handlers or middleware; after an action,
the page renders again with fresh data.

From outside the application, such as a deploy script or after editing
content elsewhere, `spark revalidate` does the same for every server sharing
the store:

```sh
spark revalidate --tag catalog --path /blog/42 --layout /blog
```

It needs the shared store (`--kv` or `SPARK_KV_URL`): servers without one keep
their cache in their own memory. See [CLI](cli.md#spark-revalidate).

## The key-value store

```ts
import { kv } from '@jaldis/spark/kv';

await kv.set('greeting', { text: 'hello' }, { ttl: 3600 });
const greeting = await kv.get<{ text: string }>('greeting');
await kv.delete('greeting');
```

Values are stored as JSON. By default the store is in the server's memory.
With Redis, every server of the application shares it:

```sh
spark start --kv redis://cache.internal:6379
SPARK_KV_URL=redis://cache.internal:6379 spark start
```

The URL comes from the environment, never from the build. Keys get the prefix
`kv.prefix` from `spark.config.ts` (`spark:` by default), so applications can
share one Redis server. The same store backs `fetchCache.store: 'kv'` and the
invalidations; asking for the `kv` store without a shared store fails at
startup instead of quietly using memory.

In Rust, `RouteContext::kv()` and the `spark_kv::Kv` type give the same store;
see [native code](native.md).
