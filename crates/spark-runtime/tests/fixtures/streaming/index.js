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

import { helper } from './helper.js';
import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage();

export default async function handler(request) {
  const url = new URL(request.url);
  return storage.run({ path: url.pathname }, () => {
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(`<p>${helper(request.method)} ${storage.getStore().path}</p>`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        controller.enqueue(new TextEncoder().encode(`<p>late ${storage.getStore().path}</p>`));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 201,
      headers: { 'content-type': 'text/html', 'x-agent': request.headers.get('user-agent') ?? '' },
    });
  });
}
