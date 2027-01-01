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

import { cacheLife } from '@jaldis/spark/cache';

// Stricter than the layout's 'shell': no holes at all.
export const ensureStatic = 'navigation';

// eslint-disable-next-line @typescript-eslint/require-await -- 'use cache' functions must be async
async function edition(): Promise<string> {
  'use cache';
  cacheLife('hours');
  return `Edition of ${new Date().toISOString()}`;
}

export default async function Whole() {
  return (
    <main>
      <h1>Stored whole</h1>
      <p id="edition">{await edition()}</p>
    </main>
  );
}
