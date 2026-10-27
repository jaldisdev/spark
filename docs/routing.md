# Routing

The route tree comes from the files under `src/routes`, from `src/routes.ts`,
or from both. Rust matches every request against it; the result, a _plan_,
says which page, layouts and parallel routes answer.

## Files

A directory is a URL segment; files with conventional names give it meaning.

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
src/routes/blog/[slug]/page.tsx            /blog/hello-world
src/routes/blog/[id:int]/page.tsx          /blog/42
src/routes/docs/[...path]/page.tsx         /docs/a/b/c
src/routes/shop/[[...filters]]/page.tsx    /shop and /shop/red/large
src/routes/files/report-[year:int].pdf/…   /files/report-2026.pdf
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
src/routes/(marketing)/layout.tsx
src/routes/(marketing)/pricing/page.tsx      /pricing
src/routes/(workspace)/layout.tsx
src/routes/(workspace)/projects/page.tsx     /projects
```

Group names appear in `useSelectedLayoutSegments()`, so a layout can tell
which group it renders.

## Parallel routes

`@name` directories are slots: separate parts of a layout that the URL fills
independently.

```
src/routes/(workspace)/layout.tsx
src/routes/(workspace)/projects/page.tsx
src/routes/(workspace)/@console/default.tsx
src/routes/(workspace)/@console/cockpit/[pane]/page.tsx
```

```tsx
// src/routes/(workspace)/layout.tsx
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
// src/routes/(workspace)/@dialog/preferences/page.tsx
import type { RoutePattern } from '@jaldis/spark/routes';

export const background: RoutePattern = '/projects';
```

When the browser shows nothing of the layout yet (a full load, or arriving
from another part of the application), the layout's `children` render the
page of `/projects` while the slot shows the dialog. Patterns may name the
URL's parameters (`'/projects/[project:slug]'`). Arriving from a page of the
layout, the page behind stays what it was. To close the modal, see
[navigation](navigation.md#closing-a-modal).

## Host routing

A `(host=…)` group holds routes for some hosts only:

```
src/routes/(host=docs.example.com,docs.example.org)/layout.tsx
src/routes/(host=docs.example.com,docs.example.org)/page.tsx
src/routes/(host=docs.example.com,docs.example.org)/[...topic]/page.tsx
```

Requests for those hosts are answered by the group first, even where a route
for all hosts would be more specific; other hosts never see it. Host names are
lowercase, without a port. Host groups cannot sit inside slots or each other.
For rule-based cases, redirects and rewrites can also test the host (see
[configuration](configuration.md)).

## Routes in code

`src/routes.ts` declares routes in code, as an alternative to directories or
beside them. Each entry becomes the files a directory would have, so the same
rules apply and a clash with a file is reported.

```ts
// src/routes.ts
import { defineRoutes, group, host, route, slot } from '@jaldis/spark/routes';

export default defineRoutes([
  route('/legal/[document:slug]', { page: './views/legal.tsx' }),
  group('admin', { layout: './admin/layout.tsx' }, [
    route('/admin/users', { page: './admin/users.tsx' }),
  ]),
  host('status.example.com', { layout: './status/layout.tsx' }, [
    route('/', { page: './status/page.tsx' }),
  ]),
]);
```

Paths are relative to `routes.ts`.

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
