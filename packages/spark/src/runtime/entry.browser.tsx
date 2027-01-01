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

import {
  createFromFetch,
  createFromReadableStream,
  createTemporaryReferenceSet,
  encodeReply,
  setServerCallback,
} from '@vitejs/plugin-rsc/browser';
import { StrictMode } from 'react';
import type { ReactFormState } from 'react-dom/client';
import { hydrateRoot } from 'react-dom/client';

import { interruptOf } from '../interrupts.js';
import { withBasePath, type Payload } from './payload.js';
import {
  App,
  applyPayload,
  buildHeaders,
  checkBuild,
  currentRouterState,
  initialize,
  interceptionHeaders,
  OtherBuildError,
  refresh,
} from './router.js';
import { readRscPayload } from './rsc-payload.js';

const COMPONENT_TYPE = 'text/x-component';

// Server actions called from the browser: the arguments go up, and the page
// re-rendered after the action comes back with the action's result.
setServerCallback(async (id, args) => {
  const temporaryReferences = createTemporaryReferenceSet();
  const headers: Record<string, string> = {
    accept: COMPONENT_TYPE,
    'spark-action': id,
    ...buildHeaders(),
  };
  const state = currentRouterState();
  if (state !== undefined) {
    headers['spark-router-state'] = encodeURIComponent(JSON.stringify(state));
    Object.assign(headers, interceptionHeaders());
  }
  const response = fetch(window.location.href, {
    method: 'POST',
    headers,
    body: await encodeReply(args, { temporaryReferences }),
  }).then(checkBuild);
  let payload: Payload;
  try {
    payload = await createFromFetch<Payload>(response, { temporaryReferences });
  } catch (error) {
    if (!(error instanceof OtherBuildError)) throw error;
    // The action did not run: this page's code may name actions the server
    // no longer has. The page loads anew, with the server's current code;
    // until it goes, the caller waits rather than take the action as done.
    window.location.reload();
    return new Promise<never>(() => {});
  }
  const result = payload.action;
  if (result !== undefined && 'redirect' in result) {
    window.location.assign(withBasePath(result.redirect));
    return undefined;
  }
  applyPayload(payload);
  if (result === undefined) return undefined;
  if (!result.ok) {
    throw Object.assign(new Error(result.message), { digest: result.digest });
  }
  return result.value;
});

// In development, a server module changed: render the page again with it,
// keeping the client state.
import.meta.hot?.on('rsc:update', () => {
  refresh().catch((error: unknown) => {
    console.error('refreshing after a server change failed:', error);
  });
});

declare const __SPARK_STRICT_MODE__: boolean | undefined;

// The development overlay; production bundles leave it out entirely.
const overlay = import.meta.env.DEV ? await import('./dev-overlay.js') : undefined;
overlay?.installDevOverlay();

const payload = await createFromReadableStream<Payload>(readRscPayload());
initialize(payload);
const app = <App initial={payload} />;
// Not defined at all where the bundle was not built by Spark's plugin, which
// then leaves React as it is
const strict = typeof __SPARK_STRICT_MODE__ !== 'undefined' && __SPARK_STRICT_MODE__;
hydrateRoot(document, strict ? <StrictMode>{app}</StrictMode> : app, {
  formState: (payload.formState ?? null) as ReactFormState | null,
  // React logs these itself only when no callback is given. An interrupt a
  // boundary caught is a decision it carries out (a redirect followed, a
  // not-found page shown), not a failure to report.
  onCaughtError(error: unknown, info: { componentStack?: string | undefined }) {
    if (interruptOf(error) !== undefined) return;
    console.error(error);
    overlay?.reportClientError(error, 'caught', info.componentStack);
  },
  ...(overlay === undefined
    ? {}
    : {
        onUncaughtError(error: unknown, info: { componentStack?: string | undefined }) {
          console.error(error);
          overlay.reportClientError(error, 'runtime', info.componentStack);
        },
        onRecoverableError(error: unknown, info: { componentStack?: string | undefined }) {
          console.warn(error);
          overlay.reportClientError(error, 'recoverable', info.componentStack);
        },
      }),
});
