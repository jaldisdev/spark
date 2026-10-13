# Testing

## Redirects and rewrites

`@jaldis/spark/testing` runs a request through the configuration's headers,
redirects and rewrites, with the same Rust code the server runs:

```ts
import { describe, expect, it } from 'vitest';
import { getResponseFromConfig, REWRITE_HEADER } from '@jaldis/spark/testing';

import config from '../spark.config';

describe('routing', () => {
  it('sends readers without a session to login', async () => {
    const response = await getResponseFromConfig(config, { url: 'https://example.com/account' });
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/login?next=/account');
  });

  it('rewrites by cookie', async () => {
    const response = await getResponseFromConfig(config, {
      url: 'https://example.com/en/contacts',
      cookies: { auth: '1' },
    });
    expect(response.headers.get(REWRITE_HEADER)).toBe('/en/connections');
  });
});
```

A redirect answers with its status and `location`; a rewrite answers 200 with
the target in the `spark-rewrite` header; configured headers are set either
way.

Static files are not considered. Whether rewrites after files and fallback
rewrites apply depends on the routes; pass them to decide exactly:

```ts
await getResponseFromConfig(config, request, { routes: ['[locale]/about/page.tsx'] });
```

Without them, no route is taken to answer. The helper runs `spark rules`
through the `binary` option, `$SPARK_BINARY`, or else `spark` on the path,
which inside package scripts is the `spark` command of `@jaldis/spark`: it
uses the application's own binary after `spark build`, else the prebuilt
one.

## End-to-end

Run Playwright against `spark start` after `spark build`, and against `spark
dev` for what only development does. The [showcase](../examples/showcase)
does both: `playwright.config.ts` starts the servers, and `e2e/` holds the
tests, from streaming and client navigation to server actions without
JavaScript, the data cache and the error overlay.

## Native code

Native handlers are tested like any Rust: build a server with
`spark::Spark::builder()`, the application's `native()` and a test bundle, and
send it requests. See `crates/spark-example-native/tests` in the repository.
