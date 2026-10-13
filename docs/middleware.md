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
// src/routes/(admin)/middleware.ts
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

## Streaming

A page streams: when middleware gets the response from `next`, the head is
there and the body still arriving. Changing headers is cheap; reading or
transforming the body waits for all of it.
