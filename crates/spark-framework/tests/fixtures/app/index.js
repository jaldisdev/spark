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

export default async function handler(request, context) {
  const url = new URL(request.url);
  switch (url.pathname) {
    case '/':
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode('first,'));
            await new Promise((resolve) => setTimeout(resolve, 10));
            controller.enqueue(new TextEncoder().encode(`second,${url.host},${url.search}`));
            controller.close();
          },
        }),
        { headers: { 'content-type': 'text/plain' } },
      );
    case '/slow':
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode('<p>shell</p>'));
            await new Promise((resolve) => setTimeout(resolve, 500));
            controller.enqueue(new TextEncoder().encode('<p>late</p>'));
            controller.close();
          },
        }),
        { headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    case '/large':
      return new Response('spark '.repeat(1000), { headers: { 'content-type': 'image/png' } });
    case '/echo':
      return new Response(`${request.method}:${await request.text()}`);
    case '/context':
      return new Response(JSON.stringify(context ?? null), {
        headers: { 'content-type': 'application/json' },
      });
    case '/missing':
      return new Response('not here', { status: 404, headers: { 'x-reason': 'gone' } });
    default:
      throw new Error(`no route for ${url.pathname}`);
  }
}
