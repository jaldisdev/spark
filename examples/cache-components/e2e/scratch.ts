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

// Small applications of their own, written from scratch for a test: built,
// and served by `spark start` or `spark dev` where a test needs that.

import { execFile, spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const example = path.resolve(import.meta.dirname, '..');
const binary = path.resolve(example, '../../target/debug/spark');
const cli = path.join(example, 'node_modules/.bin/spark');
const environment = { ...process.env, SPARK_BINARY: binary };

export const LAYOUT = `export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`;

/**
 * Write an application of `files` under `src/app`, with `config` added to
 * its `spark.config.ts`; where it is.
 */
export async function writeApplication(
  name: string,
  files: Record<string, string>,
  config = '',
  cacheComponents = true,
): Promise<string> {
  // Inside the example, so its packages are found.
  const root = path.join(example, '.build/scratch', name);
  await rm(root, { recursive: true, force: true });
  for (const [file, content] of Object.entries({ 'layout.tsx': LAYOUT, ...files })) {
    const target = path.join(root, 'src/app', file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await writeFile(
    path.join(root, 'spark.config.ts'),
    `export default { cacheComponents: ${String(cacheComponents)}, ${config} };\n`,
  );
  return root;
}

/** Build the application at `root`; what it printed and whether it failed. */
export async function buildApplication(root: string): Promise<{ failed: boolean; output: string }> {
  try {
    const { stdout, stderr } = await run(cli, ['build', '--verbose'], {
      cwd: root,
      env: environment,
    });
    return { failed: false, output: stdout + stderr };
  } catch (error) {
    const { stdout = '', stderr = '' } = error as { stdout?: string; stderr?: string };
    return { failed: true, output: stdout + stderr };
  }
}

/** Write and build an application of `files`; what it printed and whether it failed. */
export async function build(
  name: string,
  files: Record<string, string>,
  config = '',
  cacheComponents = true,
): Promise<{ failed: boolean; output: string }> {
  return buildApplication(await writeApplication(name, files, config, cacheComponents));
}

/** A port nothing listens on just now. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === 'object' && address !== null) resolve(address.port);
        else reject(new Error('the port of a probe server is unknown'));
      });
    });
  });
}

export type Served = {
  url: string;
  /** What the server printed so far. */
  output: () => string;
  stop: () => Promise<void>;
};

/**
 * Serve the application at `root` with `spark start` (on the port its
 * configuration names) or `spark dev`, once it answers.
 */
export async function serve(root: string, command: 'start' | 'dev', port: number): Promise<Served> {
  const parameters = command === 'dev' ? ['dev', '--port', String(port)] : ['start'];
  // In a process group of its own, so stopping it stops the Spark server
  // the command starts too.
  const child = spawn(cli, parameters, { cwd: root, env: environment, detached: true });
  let printed = '';
  child.stdout.on('data', (chunk: Buffer) => (printed += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (printed += chunk.toString()));
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => {
      resolve();
    });
  });
  const running = (): boolean => child.exitCode === null && child.signalCode === null;
  const stop = async (): Promise<void> => {
    if (!running() || child.pid === undefined) return;
    process.kill(-child.pid, 'SIGTERM');
    const timeout = new Promise<'timeout'>((resolve) =>
      setTimeout(() => {
        resolve('timeout');
      }, 5_000),
    );
    if ((await Promise.race([exited, timeout])) === 'timeout') process.kill(-child.pid, 'SIGKILL');
  };
  const url = `http://localhost:${String(port)}`;
  const deadline = Date.now() + 120_000;
  try {
    for (;;) {
      if (!running()) throw new Error(`spark ${command} exited before answering:\n${printed}`);
      if (Date.now() > deadline) throw new Error(`spark ${command} did not answer:\n${printed}`);
      try {
        // Development answers 503 while its server starts.
        if ((await fetch(url)).status !== 503) break;
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        // Nothing listens yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return { url, output: () => printed, stop };
}
