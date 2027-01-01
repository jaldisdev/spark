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

'use server';

import { cookies } from '@jaldis/spark/headers';

export async function rememberName(formData: FormData): Promise<void> {
  const entered = formData.get('name');
  const name = typeof entered === 'string' ? entered.trim() : '';
  const jar = await cookies();
  if (name === '') jar.delete('name');
  else jar.set('name', name, { httpOnly: true, sameSite: 'lax' });
}

export async function like(previous: number): Promise<number> {
  const next = previous + 1;
  (await cookies()).set('likes', String(next), { sameSite: 'lax' });
  return next;
}
