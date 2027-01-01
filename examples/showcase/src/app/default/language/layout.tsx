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

import { Link } from '@jaldis/spark/link';
import { dimensions } from '@jaldis/spark/server';

import { LanguageSwitch } from '../../../components/language-switch';
import type { ReactNode } from 'react';

const GREETINGS = new Map([
  ['en', 'Hello'],
  ['de', 'Hallo'],
]);

export default async function LanguageLayout({ children }: { children: ReactNode }) {
  const language = (await dimensions()).language ?? 'en';
  return (
    <section>
      <p id="layout-greeting">{GREETINGS.get(language) ?? 'Hello'}</p>
      <nav>
        <Link href="/language">Language home</Link> ·{' '}
        <Link href="/language/other">Other language page</Link>
      </nav>
      <LanguageSwitch />
      {children}
    </section>
  );
}
