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

## Cached functions

`'use cache'` keeps what an async function returns, for every request:

```ts
// src/lib/catalog.ts
import { cacheLife, cacheTag } from '@jaldis/spark/cache';

export async function products(category: string) {
  'use cache';
  cacheLife('hours');
  cacheTag('catalog');
  return db.products.findMany({ where: { category } });
}
```

The directive goes at the top of an async function, an async component, or a
file, where it applies to every export (which must all be async functions).
A result is kept by the function, its module's code, its arguments, and the
request's [dimensions](middleware.md#request-dimensions); values an inline
function uses from around it count as arguments. Arguments and results may be
what a server component can pass to a client component, including JSX.
`children` and other elements passed in go through untouched: the cached
result holds a place for them, so a cached layout can wrap a different page
on every request.

| Directive              | Kept                                                                  | May read the request |
| ---------------------- | --------------------------------------------------------------------- | -------------------- |
| `'use cache'`          | In the data cache (`fetchCache.store`, memory by default)             | No                   |
| `'use cache: remote'`  | In the shared key-value store, for every instance                     | No                   |
| `'use cache: private'` | For the request only: repeated calls with the same arguments run once | Yes                  |

Inside `'use cache'`, `cookies()`, `headers()`, `locals()` and `attributes()`
throw: read them outside and pass what you need. `dimensions()` may be read.

`cacheLife` says how long a result lasts, by profile name or in seconds:

| Profile   | `stale` | `revalidate` | `expire` |
| --------- | ------- | ------------ | -------- |
| `default` | 5 min   | 15 min       | never    |
| `seconds` | 30 s    | 1 s          | 1 min    |
| `minutes` | 5 min   | 1 min        | 1 h      |
| `hours`   | 5 min   | 1 h          | 1 day    |
| `days`    | 5 min   | 1 day        | 1 week   |
| `weeks`   | 5 min   | 1 week       | 30 days  |
| `max`     | 5 min   | 30 days      | 1 year   |

After `revalidate`, the result is still served while one request computes
it again in the background; after `expire`, the next request waits for a new
one. `stale` is how long browsers may keep a prerendered page that used the result (see below). `cacheLife({ revalidate:
60 })` sets seconds directly, `cacheLife` in `spark.config.ts` adds profiles
or redefines these, and fields left out come from `default`. Without
`cacheLife`, a result lasts as long as `default` and the shortest of the
cached functions it called; with it, as long as it says. Called more than
once, the shortest of each field counts.

`cacheTag` names tags that `revalidateTag` invalidates; the tags of `fetch`
calls made inside count too, and both reach the functions and the page
around it. A prerendered page goes stale with the shortest `revalidate` of
what it cached.

In `spark dev` nothing is kept, as for `fetch`; the checks still apply.

## Revalidation

```ts
import { revalidatePath, revalidateTag, updateTag } from '@jaldis/spark/cache';

await revalidateTag('catalog'); // everything fetched or cached with the tag
await revalidateTag('catalog', 'max'); // … served stale while fetched again
await updateTag('catalog'); // in a server action: at once
await revalidatePath('/blog/42'); // everything fetched while rendering this page
await revalidatePath('/blog', 'layout'); // … and every page at and below /blog
```

Invalidated data is not served again: the next request fetches it. With a
profile (`'max'`, `'hours'`, one of your own) or `{ expire: 3600 }`, it is
served stale while one request fetches it again, for at most that profile's
`expire`; after that it is not served at all. `updateTag` invalidates at
once and works only in server actions, so the page an action renders shows
what it changed. With a shared store, an invalidation on one server reaches
all of them; stale serving ends by the clock, so their clocks should agree.
Data fetched while an invalidation was happening is stored as already stale.

Call these from server actions, route handlers or middleware; after an action,
the page renders again with fresh data.

A prerendered page's payload tells the browser how long it may reuse it
when prefetched: the shortest `stale` of the cached functions it rendered
with, and at least 30 seconds. Other pages' prefetches are used for 30
seconds.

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
