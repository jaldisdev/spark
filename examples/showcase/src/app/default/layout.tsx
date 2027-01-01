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

import { CollectedStyles } from '../../components/collected-styles';
import { WhereAmI } from '../../components/where-am-i';
import type { Metadata, Viewport } from '@jaldis/spark/metadata';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: { template: '%s · Spark demo', default: 'Spark demo' },
  description: 'A small application exercising Spark.',
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: [
    { color: '#ffffff', media: '(prefers-color-scheme: light)' },
    { color: '#111111', media: '(prefers-color-scheme: dark)' },
  ],
};

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
      </head>
      <body>
        <header>
          <strong>Spark demo</strong>
          <nav>
            <Link href="/">Home</Link> · <Link href="/about">About</Link> ·{' '}
            <Link href="/blog/7">Post 7</Link> · <Link href="/projects">Projects</Link> ·{' '}
            <Link href="/cockpit/billing">Billing console</Link> ·{' '}
            <Link href="/guestbook">Guestbook</Link> · <Link href="/old-about">Old about</Link> ·{' '}
            <Link href="/posts/9">Post 9 (rewritten)</Link> ·{' '}
            <a href="/about">About (plain link)</a>
          </nav>
        </header>
        <CollectedStyles />
        <WhereAmI />
        <main>{children}</main>
      </body>
    </html>
  );
}
