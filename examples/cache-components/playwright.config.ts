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

import { defineConfig } from '@playwright/test';

import { REDIS_PORT } from './e2e/redis';

const ci = process.env['CI'] !== undefined;

// `production` runs against `spark start`, so `spark build` must have run;
// `development` against `spark dev`.
export default defineConfig({
  testDir: './e2e',
  workers: 1,
  forbidOnly: ci,
  retries: ci ? 1 : 0,
  reporter: ci ? [['github'], ['list']] : 'list',
  use: { trace: 'retain-on-failure' },
  projects: [
    {
      name: 'production',
      testDir: './e2e/production',
      use: { baseURL: 'http://localhost:3200' },
    },
    {
      name: 'development',
      testDir: './e2e/development',
      use: { baseURL: 'http://localhost:3201' },
    },
  ],
  webServer: [
    {
      // The shared store, for 'use cache: remote'; in CI a service provides it.
      command: `redis-server --port ${String(REDIS_PORT)} --save "" --appendonly no`,
      port: REDIS_PORT,
      reuseExistingServer: true,
    },
    {
      command: `node e2e/wait-for-port.ts ${String(REDIS_PORT)} && pnpm start`,
      env: { SPARK_KV_URL: `redis://127.0.0.1:${String(REDIS_PORT)}` },
      url: 'http://localhost:3200/',
      reuseExistingServer: !ci,
    },
    {
      command: 'pnpm dev --port 3201',
      url: 'http://localhost:3201/',
      reuseExistingServer: !ci,
      timeout: 300_000,
    },
  ],
});
