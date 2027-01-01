//
// This source file is part of the Spark open source project.
//
// Copyright (c) 2026-present Jaldis B.V.
//
// Licensed under the MIT OR Apache-2.0 license (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://opensource.org/licenses/MIT
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//

import type { ReactNode } from 'react';

const TITLES: Record<number, string> = {
  400: 'Bad request',
  401: 'Sign-in required',
  403: 'Access denied',
  404: 'Page not found',
  405: 'Method not allowed',
  500: 'Internal server error',
  502: 'Bad gateway',
  503: 'Service unavailable',
  504: 'Gateway timeout',
};

const REASONS: Record<number, string> = {
  401: 'You need to sign in to see this page.',
  403: 'You may not see this page.',
  404: 'This page could not be found.',
  500: 'Something went wrong.',
  503: 'The service is unavailable. Please try again shortly.',
};

// The page may render inside an application's own layout, so every rule is
// scoped to its root element, and its custom properties stay off `:root`.
const STYLES = `
[data-default-error] {
  --bg: oklch(95.7% 0.012 266.3);
  --surface: oklch(100% 0 0);
  --border-2: oklch(84.8% 0.028 272.5);
  --text: oklch(21.6% 0.006 56.043);
  --text-muted: oklch(55.3% 0.013 58.071);
  --error: oklch(27.8% 0.004 56.037);
  --mono: ui-monospace, "Cascadia Code", "SF Mono", Menlo, Consolas, "Courier New", monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
  color-scheme: light dark;
  box-sizing: border-box;
  min-height: 100vh;
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.6;
  text-align: left;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}

@media (prefers-color-scheme: dark) {
  [data-default-error] {
    --bg: oklch(17.8% 0.011 266.3);
    --surface: oklch(21.8% 0.013 267.4);
    --border-2: oklch(38.4% 0.023 272.5);
    --text: oklch(92.8% 0.005 56.043);
    --text-muted: oklch(69.5% 0.012 58.071);
    --error: oklch(89.5% 0.004 56.037);
  }
}

/* An application's own body margin would frame the page. */
body:has([data-default-error]) {
  margin: 0;
}

[data-default-error] *,
[data-default-error] *::before,
[data-default-error] *::after {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
}

[data-default-error] main {
  max-width: 760px;
  margin: 0 auto;
  padding: 96px 24px 72px;
}

[data-default-error] .status {
  font-family: var(--mono);
  font-size: clamp(80px, 14vw, 128px);
  font-weight: 700;
  line-height: 1;
  letter-spacing: -0.04em;
  color: var(--error);
  margin-bottom: 10px;
  opacity: 0.88;
}

[data-default-error] h1 {
  font-size: 18px;
  font-weight: 500;
  color: var(--text);
  margin-bottom: 22px;
  letter-spacing: -0.01em;
}

[data-default-error] .reason {
  display: inline-block;
  max-width: 100%;
  padding: 12px 14px;
  background: var(--surface);
  border: 1px solid var(--border-2);
  border-radius: 8px;
  font-family: var(--mono);
  font-size: 13px;
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.65;
}
`;

function titleOf(status: number): string {
  return TITLES[status] ?? (status >= 500 ? 'Server error' : 'Request failed');
}

/**
 * The error page shown where an application has none of its own: inside its
 * layouts in place of a missing `not-found.tsx` or `error.tsx`.
 */
export function DefaultError({
  status,
  message,
}: {
  status: number;
  message: string | undefined;
}): ReactNode {
  return (
    <div data-default-error="">
      <meta name="robots" content="noindex" />
      <style>{STYLES}</style>
      <main>
        <div className="status" aria-label={`HTTP ${String(status)}`}>
          {status}
        </div>
        <h1>{titleOf(status)}</h1>
        <p className="reason">
          {message ?? REASONS[status] ?? 'The request could not be answered.'}
        </p>
      </main>
    </div>
  );
}

/**
 * A complete document around {@link DefaultError}, for when the root layout
 * itself failed and the application has no `global-error.tsx`.
 */
export function DefaultErrorDocument({
  status,
  message,
}: {
  status: number;
  message: string | undefined;
}): ReactNode {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${String(status)}: ${titleOf(status)}`}</title>
      </head>
      <body>
        <DefaultError status={status} message={message} />
      </body>
    </html>
  );
}
