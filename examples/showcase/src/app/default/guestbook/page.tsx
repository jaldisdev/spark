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

import { cookies } from '@jaldis/spark/headers';
import type { Metadata } from '@jaldis/spark/metadata';

import { rememberName } from './actions';
import { LikeButton } from './like-button';

export const metadata: Metadata = { title: 'Guestbook' };

export default async function Guestbook() {
  const jar = await cookies();
  const name = jar.get('name')?.value;
  const likes = Number(jar.get('likes')?.value ?? 0);
  return (
    <>
      <h1>{name === undefined ? 'Guestbook' : `Welcome back, ${name}`}</h1>
      <form action={rememberName}>
        <input name="name" placeholder="Your name" />
        <button type="submit">Remember me</button>
      </form>
      <LikeButton initial={likes} />
    </>
  );
}
