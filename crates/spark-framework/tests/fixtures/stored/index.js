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

const commands = globalThis[Symbol.for('spark.commands')];

export default async function handler(request) {
  const url = new URL(request.url);
  const key = url.searchParams.get('key');
  switch (url.pathname) {
    case '/set': {
      const ttl = url.searchParams.get('ttl');
      await commands.invoke('kv', 'set', [
        key,
        url.searchParams.get('value'),
        ttl === null ? null : Number(ttl),
      ]);
      return new Response('stored');
    }
    case '/get':
      return Response.json(await commands.invoke('kv', 'get', [key]));
    case '/delete':
      return Response.json(await commands.invoke('kv', 'delete', [key]));
    case '/invalidate':
      await commands.invoke('spark', 'invalidate', [[url.searchParams.get('tag')]]);
      return new Response('invalidated');
    default:
      return new Response('unknown', { status: 404 });
  }
}
