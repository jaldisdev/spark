# Routing

The route tree comes from one of two places, never both:

- **Directories**: the files under `src/app`.
- **Code**: `src/routes.ts`, or `src/routes/index.ts` when the declarations
  are split across the modules of `src/routes`. When either exists, it
  declares every route and `src/app` is not read.

Rust matches every request against the tree; the result, a _plan_, says which
page, layouts and parallel routes answer.

## Files

A directory under `src/app` is a URL segment; files with conventional names
give it meaning.

| File                                                 | Role                                                              |
| ---------------------------------------------------- | ----------------------------------------------------------------- |
| `page.tsx`                                           | The page at this URL.                                             |
| `layout.tsx`                                         | Wraps everything below; stays mounted across navigations.         |
| `template.tsx`                                       | Like a layout, but mounted afresh on every navigation.            |
| `loading.tsx`                                        | Shown while the page below streams in.                            |
| `error.tsx`                                          | Shown when something below fails.                                 |
| `not-found.tsx`, `forbidden.tsx`, `unauthorized.tsx` | Shown for those interrupts.                                       |
| `global-error.tsx`                                   | Replaces the root layout when even it fails.                      |
| `default.tsx`                                        | What a parallel route shows when the URL addresses nothing in it. |
| `route.ts` / `route.rs`                              | A request handler instead of a page.                              |
| `middleware.ts` / `middleware.rs`                    | Middleware for this directory and below.                          |

Files are TypeScript or JavaScript (`.tsx`, `.ts`, `.jsx`, `.js`); `route` and
`middleware` may also be Rust (see [native code](native.md)). Directories
starting with `_` or `.` are ignored, so `_components/` can sit beside routes.

A directory holds a page or a route handler, not both, and one file of each
kind: `route.rs` beside `route.ts` is refused.

## Dynamic segments

```
src/app/blog/[slug]/page.tsx               /blog/hello-world
src/app/blog/[id:int]/page.tsx             /blog/42
src/app/docs/[...path]/page.tsx            /docs/a/b/c
src/app/shop/[[...filters]]/page.tsx       /shop and /shop/red/large
src/app/files/report-[year:int].pdf/…      /files/report-2026.pdf
```

`[name]` captures a segment, `[name:converter]` captures it through a
converter, `[...name]` the rest of the path (one segment or more), and
`[[...name]]` the rest of the path or nothing. A segment may mix fixed text
and parameters.

### Converters

| Converter           | Matches                   | Value      |
| ------------------- | ------------------------- | ---------- |
| `str` (default)     | any segment               | `string`   |
| `slug`              | letters, digits, `-`, `_` | `string`   |
| `int`               | up to 15 digits           | `number`   |
| `uuid`              | a UUID                    | `string`   |
| `path` (catch-alls) | the rest of the path      | `string[]` |

Pages receive values already converted: `params.id` is a `number` for
`[id:int]`. A segment the converter refuses does not match, and the next
candidate is tried.

Applications add converters in `spark.config.ts`:

```ts
export default defineConfig({
  converters: {
    year: { pattern: '[0-9]{4}', rank: 5, type: 'integer' },
  },
});
```

### Which route wins

Siblings are ordered by specificity, not by the order they were written in:
fixed text first, then converters by their `rank` (`int` and `uuid` 10,
custom converters 30 unless they say otherwise, `slug` 40, `str` 50), then
catch-alls. `/blog/[id:int]` and `/blog/[slug]` can therefore live side by
side: `/blog/42` is the first, `/blog/hello` the second. Two siblings the
ranks cannot order are a build error.

## Groups

`(name)` directories organise routes and carry layouts without adding to the
URL:

```
src/app/(marketing)/layout.tsx
src/app/(marketing)/pricing/page.tsx         /pricing
src/app/(workspace)/layout.tsx
src/app/(workspace)/projects/page.tsx        /projects
```

Group names appear in `useSelectedLayoutSegments()`, so a layout can tell
which group it renders.

## Parallel routes

`@name` directories are slots: separate parts of a layout that the URL fills
independently.

```
src/app/(workspace)/layout.tsx
src/app/(workspace)/projects/page.tsx
src/app/(workspace)/@console/default.tsx
src/app/(workspace)/@console/cockpit/[pane]/page.tsx
```

```tsx
// src/app/(workspace)/layout.tsx
import type { LayoutProps } from '@jaldis/spark/routes';

export default function Workspace({ children, console }: LayoutProps<'/projects', 'console'>) {
  return (
    <>
      <section>{children}</section>
      <aside>{console}</aside>
    </>
  );
}
```

Every slot is matched against the URL on its own. On a full page load, a slot
the URL does not address shows its `default.tsx` (without one, the URL is not
found). On a client navigation it keeps showing what it showed.

### Modals and their background

A slot used as a modal leaves the layout's page empty when its URL is opened
directly: nothing is behind it. A page in a slot can name what should be:

```tsx
// src/app/(workspace)/@dialog/preferences/page.tsx
import type { RoutePattern } from '@jaldis/spark/routes';

export const background: RoutePattern = '/projects';
```

When the browser shows nothing of the layout yet (a full load, or arriving
from another part of the application), the layout's `children` render the
page of `/projects` while the slot shows the dialog. Patterns may name the
URL's parameters (`'/projects/[project:slug]'`). Arriving from a page of the
layout, the page behind stays what it was. A layout in the slot may declare
`background` too, for every page below it; a deeper layout or the page itself
overrides it. To close the modal, see
[navigation](navigation.md#closing-a-modal).

### Intercepting routes

An intercepting route shows a URL inside a slot, over the page the browser
shows, when a link leads there from that page. Loaded directly or reloaded,
the URL shows its own page. A photo opened from a feed is the classic case:

```
src/app/feed/layout.tsx
src/app/feed/page.tsx
src/app/feed/@modal/default.tsx
src/app/feed/@modal/(..)photos/[id:int]/page.tsx     /photos/42 from /feed
src/app/photos/[id:int]/page.tsx                     /photos/42 otherwise
```

The marker before the directory name says where the intercepted URL starts,
counted from the URL of the layout holding the slot:

| Marker     | Starts at             | `feed/@modal/…` intercepts   |
| ---------- | --------------------- | ---------------------------- |
| `(.)`      | the layout's URL      | `(.)photos` → `/feed/photos` |
| `(..)`     | one segment above it  | `(..)photos` → `/photos`     |
| `(..)(..)` | two segments above it |                              |
| `(...)`    | the root              | `(...)login` → `/login`      |

Only URL segments count: groups and slots add none. An intercepting route
sits directly in a slot, and every page in it must stand in for a page the
URL leads to without it; otherwise the build fails.

The route answers client navigations from any page the layout shows,
including from inside the intercepting route itself (the next photo opens in
the same modal). Leaving it by a link to a URL it does not intercept closes
it, as do [dismissing it](navigation.md#closing-a-modal) and the Back
button. `router.refresh()` and server actions keep it open. A slot's
middleware applies to the intercepting route, as to any route in the slot,
while the middleware next to the URL's own page does not run.

## Hosts

One application can serve several sites, each under host names of its own.
`hosts` in `spark.config.ts` names them:

```ts
export default defineConfig({
  hosts: {
    docs: ['docs.example.com', 'docs.localhost'],
  },
});
```

Each name is a directory under `src/app` holding that site's whole tree, root
layout included. `src/app/default` holds the tree for every host the setting
does not list, so configuring hosts moves the application's own routes there:

```
src/app/docs/layout.tsx              docs.example.com/
src/app/docs/[...topic]/page.tsx     docs.example.com/guide/install
src/app/default/layout.tsx           www.example.com/, and every other host
src/app/default/page.tsx
```

A request sees only the tree its host picks: routes are not looked up in the
other trees, so the same URL can be a different page on each site. Without a
`default` tree, other hosts find no routes. Host names are matched in lower
case, without the port. With hosts configured, a route file outside their
directories and `default` is an error, and so is a configured name without a
directory. `default` is not a name to configure.

### Hosts no configuration can list

Some host names are only known while a request is answered: a customer's own
domain, say, registered in a database. Name a tree with an empty list, and
let Rust middleware send such requests to it:

```ts
hosts: { standalone: [] },
```

```rust
// src/middleware.rs
pub async fn middleware(mut request: Request, next: Next) -> Response {
    if let Some(site) = registry.site_for(&request).await {
        spark::hosts::answer_with(&mut request, "standalone");
        spark::attributes::set(&mut request, "site", &site)?;
    }
    next.run(request).await
}
```

Requests the middleware leaves alone keep the tree their host picks, the
default one for every host not configured. A request in such a tree sees only
its routes, like any other; rewrites stay in it. Its pages are not
prerendered, as no host is known to render them for.

Every tree has its own `layout.tsx`, `not-found.tsx` and `global-error.tsx`,
the last also for the pages the server sends when JavaScript cannot answer at
all. Redirects, rewrites and headers can also test the host, for rule-based
cases (see [configuration](configuration.md)).

## Routes in code

`src/routes.ts` declares the routes in code instead of directories. Each entry
becomes the files a directory would have, so the same rules apply:

```ts
// src/routes.ts
import { defineRoutes, group, route } from '@jaldis/spark/routes';

export default defineRoutes([
  route('/', { layout: './views/layout.tsx', page: './views/home.tsx' }),
  route('/legal/[document:slug]', { page: './views/legal.tsx' }),
  group('admin', { layout: './admin/layout.tsx' }, [
    route('/admin/users', { page: './admin/users.tsx' }),
  ]),
]);
```

Paths are relative to the declaring module. A larger application can split
the declarations into modules of `src/routes` and combine them in
`src/routes/index.ts`:

```ts
// src/routes/index.ts
import { defineRoutes } from '@jaldis/spark/routes';
import { admin } from './admin';
import { site } from './site';

export default defineRoutes([...site, ...admin]);
```

`slot('name', files, children)` declares a parallel route. An
[intercepting route](#intercepting-routes) inside one names the URL it
intercepts as a whole pattern; Spark derives the marker from the layout's URL:

```ts
route('/feed', { layout: './feed/layout.tsx', page: './feed/page.tsx' }, [
  slot('modal', { default: './feed/no-photo.tsx' }, [
    // Laid out as feed/@modal/(..)photos/[id:int]
    intercept('/photos/[id:int]', { page: './feed/photo-modal.tsx' }),
  ]),
]),
route('/photos/[id:int]', { page: './photos/photo.tsx' }),
```

With hosts configured, `host('docs', files, children)` holds the routes of
the `docs` site, and everything outside a `host()` is the default tree. Routes
declared in code are JavaScript or TypeScript; `route.rs` handlers and
`middleware.rs` for a directory need `src/app`.

## Typed routes

The build writes `.build/types/routes.d.ts`, which registers every URL
pattern of the application with its parameters. Include it in `tsconfig.json`:

```json
{ "include": ["src", ".build/types"] }
```

Then patterns are checked wherever they are written:

```tsx
import { href, type PageProps } from '@jaldis/spark/routes';

export default async function Post({ params, searchParams }: PageProps<'/blog/[id:int]'>) {
  const { id } = await params; // number
  const query = await searchParams; // Record<string, string | string[] | undefined>
  return <a href={href('/blog/[id:int]', { id: id + 1 })}>Next</a>;
}
```

`params` and `searchParams` are promises. A layout's `params`
hold only the parameters at or above it: a layout kept across navigations must
not depend on values below it.

## Seeing the tree

`spark routes` prints the routes of a build in the order they are matched,
JavaScript and Rust alike. See [CLI](cli.md).
