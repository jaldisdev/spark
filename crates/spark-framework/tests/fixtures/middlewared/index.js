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

export const routeFiles = ['layout.tsx', 'page.tsx', 'blog/[id:int]/page.tsx'];

export const middleware = [
  { matcher: null },
  {
    matcher: [
      { source: '/admin/[[...rest]]', has: [], missing: [] },
      { source: '/blog/[id:int]', has: [{ type: 'cookie', key: 'staff' }], missing: [] },
    ],
  },
];

export default async function handler(request, context) {
  const url = new URL(request.url);
  if (url.pathname === '/resolve') {
    const commands = globalThis[Symbol.for('spark.commands')];
    const target = url.searchParams.get('path');
    return Response.json(commands.invokeSync('spark', 'resolve', [target]));
  }
  return Response.json(context ?? null);
}
