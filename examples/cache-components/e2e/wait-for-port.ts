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

// Waits until something listens on the port given, for servers that need
// another started beside them.

import { connect } from 'node:net';

const port = Number(process.argv[2]);
const deadline = Date.now() + 30_000;

function attempt(): void {
  const socket = connect(port, '127.0.0.1');
  socket.once('connect', () => {
    socket.end();
  });
  socket.once('error', () => {
    if (Date.now() > deadline) {
      console.error(`nothing listens on port ${String(port)}`);
      process.exit(1);
    }
    setTimeout(attempt, 200);
  });
}

attempt();
