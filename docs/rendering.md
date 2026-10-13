# Rendering

Pages and layouts are React Server Components. They run in the server's V8
isolates, may be `async`, and send the browser only what they render.
Components marked `'use client'` render on the server too and then hydrate in
the browser.

```tsx
// src/routes/page.tsx — a server component
import { Counter } from '../components/counter';

export default async function Home() {
  const stats = await (await fetch('https://api.example.com/stats')).json();
  return (
    <main>
      <p>{stats.visitors} visitors</p>
      <Counter initial={1} />
    </main>
  );
}
```

```tsx
// src/components/counter.tsx — a client component
'use client';

import { useState } from 'react';

export function Counter({ initial }: { initial: number }) {
  const [count, setCount] = useState(initial);
  return <button onClick={() => setCount(count + 1)}>Clicked {count} times</button>;
}
```

Props passed from server to client components must be serializable.

## Streaming

The response streams: the shell goes out first, and every `<Suspense>`
boundary follows as its content resolves. A `loading.tsx` is the boundary for
everything below its directory.

```tsx
import { Suspense } from 'react';

export default function Dashboard() {
  return (
    <Suspense fallback={<p>Loading the numbers…</p>}>
      <Numbers />
    </Suspense>
  );
}
```

Once the shell has gone out, the status is sent. An interrupt raised later
(`notFound()` inside a streaming boundary) still renders its boundary, and the
page is marked `noindex`; see [errors](errors.md).

## The root layout

`src/routes/layout.tsx` renders the document:

```tsx
export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
```

## Metadata

Pages and layouts export `metadata`, or `generateMetadata` when it depends on
the route. Levels merge from the root down; a title template applies to the
levels below it.

```tsx
import type { Metadata, Viewport } from '@jaldis/spark/metadata';
import type { PageProps } from '@jaldis/spark/routes';

// src/routes/layout.tsx
export const metadata: Metadata = {
  title: { template: '%s · Example', default: 'Example' },
  description: 'An example application.',
};
export const viewport: Viewport = { themeColor: '#ffffff' };

// src/routes/blog/[id:int]/page.tsx
export async function generateMetadata({ params }: PageProps<'/blog/[id:int]'>): Promise<Metadata> {
  const { id } = await params;
  return { title: `Post ${String(id)}`, openGraph: { type: 'article' } };
}
```

Supported: `title`, `description`, `keywords`, `applicationName`, `authors`,
`robots`, `alternates`, `openGraph`, `twitter`, `icons`, `manifest`,
`appleWebApp` and `other`; viewport `width`, `initialScale`, `themeColor` and
`colorScheme`. The tags are hoisted into `<head>`.

## Fonts

```tsx
import { localFont } from '@jaldis/spark/font';

const mona = localFont({ src: './fonts/mona.woff2', variable: '--font-mona', display: 'swap' });

export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={mona.variable}>
      <body style={{ fontFamily: mona.style.fontFamily }}>{children}</body>
    </html>
  );
}
```

`localFont` writes the `@font-face` rules, preloads the first file, and gives
a class name and a CSS variable.

## Scripts

```tsx
import { Script } from '@jaldis/spark/script';

<Script src="https://analytics.example.com/a.js" strategy="lazyOnload" />;
```

Strategies: `beforeInteractive` (in the HTML), `afterInteractive` (after
hydration; the default) and `lazyOnload` (when the browser is idle).

## Client-only components

```tsx
import { dynamic } from '@jaldis/spark/dynamic';

const Map = dynamic(() => import('../components/map'), { ssr: false, loading: () => <p>…</p> });
```

`ssr: false` skips server rendering for components that need the browser.

## Inserting into the head

Client components that collect styles while rendering (CSS-in-JS) hand them
to `useServerInsertedHTML` from `@jaldis/spark/navigation`, which places them
in the HTML as it streams.
