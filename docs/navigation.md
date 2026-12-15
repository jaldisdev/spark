# Navigation

After the first page load, the browser navigates on the client: it asks the
server for the new route's server components and merges them into the page,
keeping layouts, client state and parallel routes that the URL does not
change.

## `<Link>`

```tsx
import { Link } from '@jaldis/spark/link';

<Link href="/blog/42">Post 42</Link>
<Link href="/search?q=spark" replace scroll={false}>Search</Link>
<Link href="/pricing" prefetch="hover">Pricing</Link>
```

| Prop           |                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `replace`      | Replace the history entry instead of adding one.                                                                                     |
| `scroll`       | Scroll to the top, or the fragment, afterwards. Default `true`.                                                                      |
| `prefetch`     | `'hover'`, `'viewport'` or `false` (default): load the target ahead of time.                                                         |
| `prefetchFull` | Load the whole page ahead of time, rendered for this visitor, not only the shell of a page with [holes](rendering.md#static-shells). |

A plain `<a>` is an ordinary browser navigation: a full page load. Use it for
links the client router should not handle. Modified clicks (new tab, new
window) behave as the browser does for any link.

Redirects the server answers with, from `spark.config.ts` or from
`redirect()` in a page, are followed on the client.

## What the server renders

The client sends the segment tree it shows. The server compares it with the
new route and renders only the parts that changed; layouts above the change
stay as they are, and so does their state. Parallel routes the new URL does
not address keep their content. `spark-refresh` (what `router.refresh()`
sends) renders everything again.

## Hooks

All from `@jaldis/spark/navigation`, for client components:

```tsx
'use client';

import {
  useParams,
  usePathname,
  useRouter,
  useSearchParams,
  useSelectedLayoutSegment,
  useSelectedLayoutSegments,
} from '@jaldis/spark/navigation';

const router = useRouter(); // push, replace, refresh, back, forward, prefetch
const pathname = usePathname(); // '/blog/42'
const query = useSearchParams(); // URLSearchParams
const params = useParams<'/blog/[id:int]'>(); // { id: 42 }
const segments = useSelectedLayoutSegments(); // ['(marketing)', 'blog', '42']
const segment = useSelectedLayoutSegment('console'); // in a parallel route
```

`useSelectedLayoutSegments` includes group names such as `(marketing)`, so a
shared layout can tell which group it renders.

`router.refresh()` renders the current route again on the server, keeping
client state; use it after changing data from the client.

## Closing a modal

`router.dismiss(slot)` and `<Link dismiss={slot}>` close a parallel route,
such as a modal, without the dead ends of `router.back()`:

```tsx
'use client';

import { Link } from '@jaldis/spark/link';
import { useRouter } from '@jaldis/spark/navigation';

export function DialogActions() {
  const router = useRouter();
  return (
    <>
      <Link dismiss="dialog">Close</Link>
      <button
        onClick={() => {
          router.dismiss('dialog');
        }}
      >
        Cancel
      </button>
    </>
  );
}
```

- When the tab's history holds the entry the modal was opened from, dismissing
  goes back there, past any steps taken inside the modal, with that page as it
  was. This holds across reloads.
- When it does not (the modal's URL was opened in a new tab, shared, or typed),
  the current entry is replaced by the page behind the modal: the page's
  [`background`](routing.md#modals-and-their-background), or else the URL of
  the layout that holds the slot. The tab is never emptied, and Back does not
  reopen the modal.
- `dismiss(slot, { fallback })` or `<Link dismiss href>` names that page
  instead. A dismissing link's `href` is where it leads without JavaScript or
  in a new tab.

`dismiss` takes the slot's name without the `@` (`@dialog` is `'dialog'`).
Layouts at different levels may each have a slot of the same name, such as an
application-wide `@dialog` and one in a nested layout: dismissing closes the
one the link or the `useRouter()` caller is rendered in, or, called from
outside both, the innermost one open. With
the generated route types included, it is checked against the application's
slots (`SlotName` from `@jaldis/spark/routes`), so a misspelt name fails to
compile.

The browser's Back button closes a modal as it always does.

## Scroll and history

Back and forward restore the page from the history entry without asking the
server again, and restore the scroll position. When the request
[dimensions](middleware.md#request-dimensions) have changed since, the
entries are fetched again instead.
