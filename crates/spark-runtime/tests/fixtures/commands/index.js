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

import { agent, double, explode, lookup, refuse, shout } from 'spark:plugin/demo';

async function attempt(call) {
  try {
    return { value: await call() };
  } catch (error) {
    return { error: error.message };
  }
}

export default async function handler() {
  // A pause between calls checks that the request is still known after an
  // await, not only at the start of the handler.
  const doubled = double(21);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const looked = await lookup('de', ['greeting', 'farewell']);
  return Response.json({
    doubled,
    shouted: shout('hello'),
    looked,
    plain: Object.getPrototypeOf(looked) === Object.prototype,
    agent: await agent(),
    refused: await attempt(() => refuse()),
    exploded: await attempt(() => explode()),
    asyncAsSync: await attempt(() => import('spark:plugin/missing')),
  });
}
