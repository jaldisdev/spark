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

import { hello } from 'spark:native/greetings';

export const routeFiles = ['page.tsx', 'api/js/route.ts', 'greet/route.ts'];

export default async function handler(request, context) {
  if (new URL(request.url).pathname === '/greet') {
    return new Response(hello('ada'));
  }
  const headers = new Headers();
  // The application's own cookie of the same name goes out after the one
  // Rust middleware set, so it is the one the browser keeps.
  if (request.headers.has('x-set-theme')) headers.append('set-cookie', 'theme=javascript; Path=/');
  return Response.json(
    {
      answeredBy: 'javascript',
      route: context?.route?.leaf ?? null,
      ...(request.headers.has('cookie') ? { cookie: request.headers.get('cookie') } : {}),
    },
    { headers },
  );
}
