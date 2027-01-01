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

import { inter } from '../../../fonts/inter';
import { lobster } from '../../../fonts/lobster/font';
import type { Metadata } from '@jaldis/spark/metadata';

export const metadata: Metadata = { title: 'Fonts' };

export default function Fonts() {
  return (
    <div className={`${lobster.variable} ${inter.variable}`}>
      <h1 id="local-font" className={lobster.className}>
        A local font
      </h1>
      <p id="google-font" className={inter.className}>
        A font from Google Fonts, served by the application.
      </p>
      <p id="variable-font" style={{ fontFamily: 'var(--font-lobster)' }}>
        Through its CSS variable.
      </p>
    </div>
  );
}
