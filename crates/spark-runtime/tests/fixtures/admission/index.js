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

// Requests that keep the isolate busy (`/work`), requests that only wait
// (`/wait`), and how many requests were in progress when each began.
let current = 0;
let highestLate = 0;
const started = Date.now();

function spin(milliseconds) {
  const until = Date.now() + milliseconds;
  while (Date.now() < until) {
    // Busy on purpose.
  }
}

export default async function handler(request) {
  const url = new URL(request.url);
  if (url.pathname === '/highest-late') return new Response(String(highestLate));
  current += 1;
  if (url.searchParams.has('late')) highestLate = Math.max(highestLate, current);
  try {
    if (url.pathname === '/work') {
      for (let step = 0; step < 10; step += 1) {
        spin(5);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    } else {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return new Response(`done after ${String(Date.now() - started)} ms`);
  } finally {
    current -= 1;
  }
}
