//
// This source file is part of the Spark open source project.
//
// Copyright (c) 2026 Jaldis B.V.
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

import { defineConfig } from '@playwright/test';

const ci = process.env['CI'] !== undefined;

// Runs against `spark start`, so `spark build` must have run.
export default defineConfig({
  testDir: './e2e',
  workers: 1,
  forbidOnly: ci,
  retries: ci ? 1 : 0,
  reporter: ci ? [['github'], ['list']] : 'list',
  use: { trace: 'retain-on-failure', baseURL: 'http://localhost:3200' },
  webServer: [{ command: 'pnpm start', url: 'http://localhost:3200/', reuseExistingServer: !ci }],
});
