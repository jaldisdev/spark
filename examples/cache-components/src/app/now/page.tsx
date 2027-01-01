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

import { connection } from '@jaldis/spark/server';
import { Suspense } from 'react';

async function Now() {
  // Per request: the time is read once the request is there.
  await connection();
  return <p id="now">{new Date().toISOString()}</p>;
}

export default function NowPage() {
  return (
    <main>
      <h1>Now</h1>
      <Suspense fallback={<p id="now-loading">Checking the time…</p>}>
        <Now />
      </Suspense>
    </main>
  );
}
