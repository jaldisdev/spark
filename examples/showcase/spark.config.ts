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

import { defineConfig } from '@jaldis/spark/config';

export default defineConfig({
  // src/app/docs answers docs.localhost; src/app/default every other host.
  hosts: { docs: ['docs.localhost'] },
  converters: {
    year: { pattern: '[0-9]{4}', rank: 5, type: 'integer' },
  },
  // A function, as when the rules come from somewhere else at build time.
  redirects: () => [{ source: '/home', destination: '/', permanent: true }],
  rewrites: {
    beforeFiles: [{ source: '/posts/[id:int]', destination: '/blog/[id]?via=posts' }],
  },
  headers: [
    {
      source: '/blog/[[...rest]]',
      headers: [{ key: 'x-section', value: 'blog' }],
    },
  ],
  server: { port: 3100 },
});
