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

/** The Redis server the production tests run with, as `playwright.config.ts` starts it. */
export const REDIS_PORT = 6391;

import { connect } from 'node:net';

/** How many keys the Redis server holds. */
export function keyCount(): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(REDIS_PORT, '127.0.0.1');
    let answer = '';
    socket.on('data', (chunk: Buffer) => {
      answer += chunk.toString('utf8');
      const match = /^:(\d+)\r\n/.exec(answer);
      if (match?.[1] !== undefined) {
        socket.end();
        resolve(Number(match[1]));
      }
    });
    socket.on('error', reject);
    socket.write('*1\r\n$6\r\nDBSIZE\r\n');
  });
}
