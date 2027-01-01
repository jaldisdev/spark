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

import { revalidatePath } from '@jaldis/spark/cache';
import { kv } from '@jaldis/spark/kv';

async function countVisit() {
  'use server';
  const current = (await kv.get<number>('visits')) ?? 0;
  await kv.set('visits', current + 1);
  await revalidatePath('/visits');
}

export default async function Visits() {
  const count = (await kv.get<number>('visits')) ?? 0;
  return (
    <main>
      <h1>Visits</h1>
      <p id="count">Counted {count}</p>
      <form action={countVisit}>
        <button type="submit">Count me</button>
      </form>
    </main>
  );
}
