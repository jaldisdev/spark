//
// This source file is part of the Spark open source project.
//
// Copyright (c) 2026 Jaldis B.V.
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

import { renderToReadableStream } from '@vitejs/plugin-rsc/rsc';
import { Layout, Page } from 'virtual:spark/app';

import type * as SsrEntry from './entry.ssr.js';

const COMPONENT_TYPE = 'text/x-component';

export default async function handler(request: Request): Promise<Response> {
  const payload = renderToReadableStream(
    <Layout>
      <Page />
    </Layout>,
  );

  if (request.headers.get('accept')?.includes(COMPONENT_TYPE) === true) {
    return new Response(payload, {
      headers: { 'content-type': `${COMPONENT_TYPE};charset=utf-8`, vary: 'accept' },
    });
  }

  const ssr = await import.meta.viteRsc.loadModule<typeof SsrEntry>('ssr', 'index');
  const html = await ssr.renderHtml(payload);
  return new Response(html, {
    headers: { 'content-type': 'text/html;charset=utf-8', vary: 'accept' },
  });
}
