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

import type { ReactNode } from 'react';

import { ConsoleSegments } from '../../../components/where-am-i';

export default function WorkspaceLayout({
  children,
  console,
  dialog,
}: {
  children: ReactNode;
  console: ReactNode;
  dialog: ReactNode;
}) {
  return (
    <section>
      <div id="workspace">{children}</div>
      <aside id="console">{console}</aside>
      {dialog}
      <ConsoleSegments />
    </section>
  );
}
