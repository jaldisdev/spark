# Middleware

Middleware wraps what comes after it: it receives the request and `next`,
and returns a response. It can answer on its own, call `next` and change the
response, pass a changed request on, or rewrite to another route.

```ts
// src/middleware.ts
import type { Middleware, MiddlewareConfig } from '@jaldis/spark/middleware';

const middleware: Middleware = async (request, next) => {
  if (!request.headers.has('cookie')) {
    return Response.redirect(new URL('/login', request.url), 307);
  }
  const response = await next();
  response.headers.set('x-frame-options', 'DENY');
  return response;
};

export default middleware;

export const config: MiddlewareConfig = {
  matcher: ['/account/[[...rest]]', { source: '/admin', has: [{ type: 'cookie', key: 'staff' }] }],
};
```

### Prerendered pages

Middleware runs before every page it matches, so by default a page it matches
is rendered per request even if it asks to be
[prerendered](rendering.md#pre-rendering). Middleware that has nothing to do
for such pages, a catch-all that handles redirects for a few old URLs, say,
can step aside for them:

```ts
export const config: MiddlewareConfig = {
  matcher: ['/[[...path]]'],
  prerendered: false,
};
```

Prerendered pages are then rendered at build time and served without it. In
`spark.config.ts`, a stack entry says the same with
`{ module: '…', prerendered: false }`.

## The global stack

`src/middleware.ts` is the global middleware. For more than one, list them
in `spark.config.ts`, outermost first; then `src/middleware.ts` is not loaded
(the build warns if it exists and the list does not name it).

```ts
export default defineConfig({
  middleware: [
    './src/middleware/timing.ts',
    { module: './src/middleware/session.ts', matcher: '/account/[[...rest]]' },
    '@example/spark-middleware-csp',
  ],
});
```

A `matcher` in the list replaces the module's own. Matchers use the route
syntax plus `has` / `missing` conditions (see
[configuration](configuration.md#conditions)) and are evaluated in Rust: a
request a middleware does not match never runs it.

### Rewriting

Global middleware rewrites by passing a request for another path to `next`:

```ts
const middleware: Middleware = (request, next) => {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/legacy/')) {
    return next(new Request(new URL(url.pathname.replace('/legacy', ''), url), request));
  }
  return next();
};
```

The new path is resolved against the route tree; the page renders under the
URL the browser shows, and the middleware still wraps its response.

## Middleware for a directory

A `middleware.ts` in a route directory wraps the routes at and below it,
after the global stack, parents first. It sees the route's parameters and
may change headers, but not the URL: the route is already chosen.

```ts
// src/app/(admin)/middleware.ts
import type { RouteMiddleware } from '@jaldis/spark/middleware';
import { forbidden } from '@jaldis/spark/navigation';

const middleware: RouteMiddleware = async (request, next, { params }) => {
  if (!(await isStaff(request))) forbidden();
  return next();
};

export default middleware;
```

With parallel routes, the middleware of every directory the matched route
passes through applies, once each.

## What JavaScript middleware covers

It runs for requests the application answers: pages, `route.ts` handlers,
server actions and client navigations. Static files are sent before it, and
`route.rs` handlers are answered without JavaScript. Middleware can set
cookies with `cookies()` and fill [`locals()`](actions.md#request-locals).

## Rust middleware

Rust middleware runs outside all JavaScript middleware and wraps every
request, static files included. See [native code](native.md#middleware).

## Request dimensions

Some values shape every page without showing in the URL: the visitor's
language and region, say, read from a cookie with `Accept-Language` as the
fallback. Rust middleware works them out once per request and sets them as
_request dimensions_:

```rust
// src/middleware.rs
use spark::route::{Next, Request, Response};

pub async fn middleware(mut request: Request, next: Next) -> Response {
    let language = language_of(&request); // from the cookie, the query, Accept-Language
    spark::dimensions::set(&mut request, "language", language);
    next.run(request).await
}
```

Server components, actions and route handlers read them with `dimensions()`:

```ts
import { dimensions } from '@jaldis/spark/server';

declare module '@jaldis/spark/server' {
  interface Dimensions {
    language?: string;
  }
}

const { language = 'en' } = await dimensions();
```

`route.rs` handlers and route middleware read them with
`context.dimension("language")`.

Dimensions keep apart what would otherwise be mixed up:

- **The data cache** keeps a cached `fetch` response per combination of
  dimensions, so a response fetched for one language is never served for
  another. Every dimension counts, including ones no page uses yet.
- **The client router** notices when the dimensions change (the visitor picked
  another language, and the cookie changed). The next navigation renders every
  layout again instead of keeping the ones on screen, and pages remembered for
  back, forward and prefetching are dropped.

Only Rust middleware sets dimensions: JavaScript middleware runs after them.
A server action that changes what they come from, such as the cookie, still
renders with the old values; the next navigation, or `router.refresh()`,
shows the new ones.

## Request attributes

Middleware often works out more than what should keep pages apart: the
visitor's session, a fresh access token, the address the request came from.
Rust middleware hands such values to the application as _request attributes_:

```rust
// src/middleware.rs
use spark::route::{Next, Request, Response};

pub async fn middleware(mut request: Request, next: Next) -> Response {
    let session = load_session(&request).await;
    if let Err(error) = spark::attributes::set(&mut request, "session", &session) {
        tracing::error!(%error, "the session could not be handed on");
    }
    next.run(request).await
}
```

Any value that serializes to JSON will do. Server components, actions and
route handlers read them with `attributes()`, typed by declaration merging:

```ts
import { attributes } from '@jaldis/spark/server';

declare module '@jaldis/spark/server' {
  interface Attributes {
    session?: { account: string; accessToken: string };
  }
}

const { session } = await attributes();
```

`route.rs` handlers and route middleware read them with
`context.attribute("session")`.

Unlike [dimensions](#request-dimensions), attributes keep nothing apart: the
data cache and the client router ignore them. They are for server code only
and are never sent to the browser unless the application passes them on.
They travel beside the request rather than in its headers, so a client cannot
forge them. Prerendered pages cannot read them, as they are rendered once
for every visitor.

## Streaming

A page streams: when middleware gets the response from `next`, the head is
there and the body still arriving. Changing headers is cheap; reading or
transforming the body waits for all of it.
