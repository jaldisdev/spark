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

'use client';

import { useEffect } from 'react';
import { redirect } from '@jaldis/spark/navigation';

// Decides after some work, outside rendering, as a page does once a sign-in link is checked
export function Later() {
  useEffect(() => {
    void (async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      redirect('/about');
    })();
  }, []);
  return <p>Checking…</p>;
}
