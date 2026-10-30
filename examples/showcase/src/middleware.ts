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

import type { Middleware, MiddlewareConfig } from '@jaldis/spark/middleware';

const middleware: Middleware = async (request, next) => {
  const url = new URL(request.url);
  const legacy = /^\/legacy-blog\/(.+)$/.exec(url.pathname);
  const response =
    legacy?.[1] === undefined
      ? await next()
      : await next(new Request(new URL(`/blog/${legacy[1]}`, url), request));
  response.headers.set('x-middleware', 'global');
  return response;
};

export default middleware;

export const config: MiddlewareConfig = {
  // Only where it does something: pages it skips can be prerendered.
  matcher: ['/', '/legacy-blog/[...path]'],
};
