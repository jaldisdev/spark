# Actions

## Server actions

Functions marked `'use server'` run on the server and are called from the
browser like ordinary functions. Forms post to them directly.

```ts
// src/app/guestbook/actions.ts
'use server';

import { revalidatePath } from '@jaldis/spark/cache';
import { cookies } from '@jaldis/spark/headers';

export async function rememberName(formData: FormData): Promise<void> {
  const name = formData.get('name');
  if (typeof name !== 'string') return;
  (await cookies()).set('name', name, { httpOnly: true, sameSite: 'lax' });
  await revalidatePath('/guestbook');
}

export async function like(previous: number): Promise<number> {
  return previous + 1;
}
```

```tsx
// a server component
<form action={rememberName}>
  <input name="name" />
  <button type="submit">Remember me</button>
</form>
```

```tsx
// a client component
'use client';

import { useActionState } from 'react';

import { like } from './actions';

export function LikeButton({ initial }: { initial: number }) {
  const [likes, action, pending] = useActionState(like, initial);
  return (
    <form action={action}>
      <button disabled={pending}>Like ({likes})</button>
    </form>
  );
}
```

After an action, the page renders again on the server and updates in place.
A `redirect()` inside an action navigates the browser.

Forms keep working without JavaScript: the browser posts them, the action
runs, and the page comes back rendered with the action's result
(`useActionState` included).

## Limits

Before an action runs, the server checks the request in Rust:

- It must come from the site's own pages: `Origin` must name the request's
  host (or, without `Origin`, `Sec-Fetch-Site` must not be `cross-site`).
  Otherwise the answer is 403. Behind a proxy that changes `Host`, or for
  pages on another of your hosts, list theirs:

  ```ts
  actions: { allowedOrigins: ['www.example.com', '*.example.com', 'localhost:8080'] },
  ```

  An entry is a host as `Origin` names it, with its port when it has one;
  `*` stands for one label.

- Its body may be up to `actions.maxBodyBytes` (1 MiB by default); a larger
  one gets 413. Uploads larger than that belong in a route handler, which
  reads its body as it arrives and has no such limit.

When a new build is deployed, a page still open from the previous one sends
its actions and navigations to a server whose browser code no longer matches
it. The server refuses them (409), and the page loads anew: a navigation
goes to its target, an action reloads the page without having run.

## Cookies and headers

```ts
import { cookies, headers } from '@jaldis/spark/headers';

const jar = await cookies();
jar.get('session')?.value;
jar.getAll();
jar.has('session');
jar.set('session', token, { httpOnly: true, secure: true, sameSite: 'lax', maxAge: 3600 });
jar.set({ name: 'session', value: token, httpOnly: true }); // the same, as one object
jar.delete('session');

const requestHeaders = await headers();
requestHeaders.get('accept-language');
```

Cookies can be set in server actions, route handlers and middleware. While a
page renders, its headers are already on their way, so setting one there is
an error.

## Request locals

`locals()` is an object that lives for one request: middleware fills it,
pages, actions and route handlers read it.

```ts
// src/middleware.ts
import { locals } from '@jaldis/spark/server';

export default async function middleware(request: Request, next: Next) {
  (await locals()).user = await loadUser(request);
  return next();
}
```

```ts
// src/server.d.ts: what the application keeps there
import '@jaldis/spark/server';

declare module '@jaldis/spark/server' {
  interface Locals {
    user?: { id: string; name: string };
  }
}
```

## Route handlers

`route.ts` answers a URL with a function per method, returning a `Response`:

```ts
// src/app/api/hello/[name]/route.ts
export async function GET(_request: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  return Response.json({ greeting: `Hello, ${name}!` });
}
```

Route handlers are not limited to `/api`; they can live anywhere in the tree.
For handlers in Rust, see [native code](native.md).
