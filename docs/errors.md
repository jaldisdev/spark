# Errors

## Interrupts

Server code ends a request early by throwing an interrupt, from
`@jaldis/spark/navigation`:

```ts
import {
  forbidden,
  httpError,
  notFound,
  permanentRedirect,
  redirect,
  unauthorized,
} from '@jaldis/spark/navigation';

notFound(); // 404, nearest not-found.tsx
forbidden(); // 403, nearest forbidden.tsx
unauthorized(); // 401, nearest unauthorized.tsx
httpError(410, { message: 'This listing was removed.' }); // any status, nearest error.tsx
redirect('/login'); // 307
permanentRedirect('/about'); // 308
```

They work in pages, layouts, `generateMetadata`, server actions and route
handlers. A redirect from a server action makes the browser navigate.

## Boundaries

The nearest file of the matching kind, looking upwards from where the
interrupt or error happened, renders in place of the failed part; layouts
above it stay.

| File               | Shown for                              |
| ------------------ | -------------------------------------- |
| `not-found.tsx`    | `notFound()`, and URLs nothing matches |
| `forbidden.tsx`    | `forbidden()`                          |
| `unauthorized.tsx` | `unauthorized()`                       |
| `error.tsx`        | errors and `httpError()`               |
| `global-error.tsx` | a failure of the root layout itself    |

`error.tsx` receives the status and, for `httpError`, the message:

```tsx
import type { ErrorProps } from '@jaldis/spark/navigation';

export default function ErrorPage({ status, message }: ErrorProps) {
  return <h1>{message ?? `Error ${String(status)}`}</h1>;
}
```

The response carries the status of the interrupt, or 500 for an error.

### After the shell has been sent

A page streams: once its shell is out, the status cannot change. An interrupt
raised later, inside a `loading.tsx` or `<Suspense>` boundary, still renders
its boundary in place, keeps the status already sent, and marks the page
`noindex` so search engines skip it.

## When JavaScript cannot answer

If no isolate can take a request, or the application fails before it renders
anything, the server sends `500.html` or `503.html`. The build renders both
from the application (its `global-error.tsx` when there is one) into
`.build/production/errors/`, so they look like the rest of the site.

## Server-side details

Production responses never contain error messages or stacks from the server;
the server logs them. Error messages a client sees are those given to
`httpError` and the message of an `Error` thrown by a server action, which the
caller receives.

## The development overlay

In `spark dev`, a trigger in the bottom-left corner counts the page's errors
and opens an overlay with one error at a time:

- server errors (rendering, server actions, route handlers, middleware), with
  where they happened and the request;
- errors in the browser: uncaught exceptions, unhandled promise rejections,
  render errors, and hydration mismatches with React's diff;
- build errors from Vite, which clear themselves once the file is fixed.

Stacks are mapped back to the files as written, frames of the application come
first with a code frame around the failing line, and frames of dependencies
and Spark fold away. File names open in the editor. Uncaught errors open the
overlay; errors React handled only count on the trigger. Esc closes it, the
arrow keys step through the errors.

The overlay is never part of a production build.
