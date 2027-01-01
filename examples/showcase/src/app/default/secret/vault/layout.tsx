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

import type { ReactNode } from 'react';
import { forbidden } from '@jaldis/spark/navigation';

// A stylesheet makes the build wrap this layout to add it; the guard must still hold
import './vault.css';

// Decides only after a lookup, while the page below has already answered with a redirect: the
// layout's refusal must still win, or the redirect would give away that the vault exists.
export default async function Vault({ children }: { children: ReactNode }) {
  await new Promise((resolve) => setTimeout(resolve, 20));
  forbidden();
  return children;
}
