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

// Builds the benchmark pages with Spark, serves them in production mode, and
// measures them with wrk. Run from the repository root:
//
//   node benchmarks/run.ts [--quick]
//
// Needs wrk on the PATH and `pnpm install` at the root.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const REPOSITORY = path.dirname(ROOT);
const QUICK = process.argv.includes('--quick');
const LOAD_SECONDS = QUICK ? 5 : 20;
const SINGLE_SECONDS = QUICK ? 3 : 10;
const WARMUP_SECONDS = QUICK ? 2 : 5;
const BUILDS = QUICK ? 1 : 3;
const CONNECTIONS = 50;
const THREADS = 4;
const TIMED_REQUESTS = QUICK ? 50 : 200;

type Server = { name: string; port: number; command: string; arguments: string[]; cwd: string };

type Load = {
  requestsPerSecond: number;
  latencyAverage: number;
  latencyP50: number;
  latencyP99: number;
  errors: number;
};

/**
 * When a response's parts arrived: its headers, the first byte of its body,
 * the first streamed content (for streaming pages), and the last byte.
 */
type Timing = { headers: number; firstByte: number; firstContent: number; lastByte: number };

type Scenario = {
  path: string;
  label: string;
  /** Text that only arrives with the first streamed content. */
  streamed?: string;
  /** Sequential requests to time; fewer for pages that take a second. */
  timedRequests?: number;
};

const SCENARIOS: Scenario[] = [
  { path: '/', label: 'Small page, prerendered' },
  { path: '/dynamic', label: 'Small page, rendered per request' },
  { path: '/list', label: '1,000-row table' },
  { path: '/stream', label: 'Streaming page (100 ms Suspense)', streamed: 'Streamed item' },
  {
    path: '/cards',
    label: 'Ten Suspense cards, data over HTTP (100, 500, 1,000 ms)',
    streamed: 'Resolved after',
    timedRequests: QUICK ? 5 : 20,
  },
  { path: '/api/json', label: 'JSON route handler' },
];

function run(
  command: string,
  arguments_: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): void {
  const result = spawnSync(command, arguments_, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  if (result.error !== undefined) {
    throw new Error(`${command} could not be started`, { cause: result.error });
  }
  if (result.status !== 0) {
    throw new Error(
      `${command} ${arguments_.join(' ')} failed with status ${String(result.status)}`,
    );
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
}

async function syncPages(): Promise<void> {
  const target = path.join(ROOT, 'spark/src/app');
  await rm(target, { recursive: true, force: true });
  await mkdir(path.dirname(target), { recursive: true });
  await cp(path.join(ROOT, 'app'), target, { recursive: true });
}

async function timeBuild(name: string, clean: string, build: () => void): Promise<number> {
  const durations: number[] = [];
  for (let attempt = 0; attempt < BUILDS; attempt += 1) {
    await rm(clean, { recursive: true, force: true });
    const started = performance.now();
    build();
    durations.push((performance.now() - started) / 1000);
  }
  console.log(`${name} builds: ${durations.map((seconds) => seconds.toFixed(2)).join(', ')} s`);
  return median(durations);
}

function start(server: Server): ChildProcess {
  return spawn(server.command, server.arguments, {
    cwd: server.cwd,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, NODE_ENV: 'production' },
  });
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once('exit', () => {
      resolve();
    });
    child.kill('SIGTERM');
  });
}

async function waitUntilReady(port: number, probe = '/dynamic'): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}${probe}`);
      await response.arrayBuffer();
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`nothing answered on port ${String(port)} within 30 s`);
}

function seconds(text: string): number {
  const match = /^([\d.]+)(us|ms|s|m)$/.exec(text.trim());
  if (match === null) throw new Error(`unreadable duration '${text}'`);
  const value = Number(match[1]);
  const unit = match[2];
  return unit === 'us'
    ? value / 1e6
    : unit === 'ms'
      ? value / 1e3
      : unit === 'm'
        ? value * 60
        : value;
}

function wrkArguments(
  url: string,
  connections: number,
  threads: number,
  duration: number,
): string[] {
  return [
    `-t${String(threads)}`,
    `-c${String(connections)}`,
    `-d${String(duration)}s`,
    '--latency',
    url,
  ];
}

function wrk(url: string, connections: number, threads: number, duration: number): Load {
  const result = spawnSync('wrk', wrkArguments(url, connections, threads, duration), {
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`wrk failed: ${result.stderr}`);
  return parseWrk(result.stdout);
}

/** `wrk` without blocking, so memory can be sampled while it runs. */
function wrkAsync(
  url: string,
  connections: number,
  threads: number,
  duration: number,
): Promise<Load> {
  return new Promise((resolve, reject) => {
    const child = spawn('wrk', wrkArguments(url, connections, threads, duration));
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('exit', (status) => {
      if (status === 0) resolve(parseWrk(output));
      else reject(new Error(`wrk failed with status ${String(status)}`));
    });
  });
}

function parseWrk(output: string): Load {
  const field = (pattern: RegExp): string => {
    const found = pattern.exec(output)?.[1];
    if (found === undefined) throw new Error(`wrk output lacks ${String(pattern)}:\n${output}`);
    return found;
  };
  const socketErrors = /Socket errors: connect (\d+), read (\d+), write (\d+), timeout (\d+)/.exec(
    output,
  );
  const errors =
    Number(/Non-2xx or 3xx responses: (\d+)/.exec(output)?.[1] ?? 0) +
    (socketErrors === null
      ? 0
      : socketErrors.slice(1).reduce((total, count) => total + Number(count), 0));
  return {
    requestsPerSecond: Number(field(/Requests\/sec:\s+([\d.]+)/)),
    latencyAverage: seconds(field(/Latency\s+([\d.]+\w+)/)),
    latencyP50: seconds(field(/50%\s+([\d.]+\w+)/)),
    latencyP99: seconds(field(/99%\s+([\d.]+\w+)/)),
    errors,
  };
}

/**
 * When the parts of sequential responses arrive, as a browser on the same
 * machine sees them: the median of each.
 */
async function timings(url: string, scenario: Scenario): Promise<Timing> {
  const headers: number[] = [];
  const first: number[] = [];
  const content: number[] = [];
  const last: number[] = [];
  const decoder = new TextDecoder();
  for (let request = 0; request < (scenario.timedRequests ?? TIMED_REQUESTS); request += 1) {
    const started = performance.now();
    const response = await fetch(url);
    headers.push((performance.now() - started) / 1000);
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error(`${url} sent no body`);
    let firstByte: number | undefined;
    let firstContent: number | undefined;
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (value !== undefined && value.length > 0) {
        firstByte ??= performance.now() - started;
        if (scenario.streamed !== undefined && firstContent === undefined) {
          text += decoder.decode(value, { stream: true });
          if (text.includes(scenario.streamed)) firstContent = performance.now() - started;
        }
      }
      if (done) break;
    }
    if (scenario.streamed !== undefined && firstContent === undefined) {
      throw new Error(`${url} never sent ${JSON.stringify(scenario.streamed)}`);
    }
    first.push((firstByte ?? Number.NaN) / 1000);
    content.push((firstContent ?? Number.NaN) / 1000);
    last.push((performance.now() - started) / 1000);
  }
  return {
    headers: median(headers),
    firstByte: median(first),
    firstContent: median(content),
    lastByte: median(last),
  };
}

/** The JavaScript a first visit to `/` loads, raw and compressed. */
async function firstLoadJavaScript(port: number): Promise<{ raw: number; gzip: number }> {
  const base = `http://127.0.0.1:${String(port)}`;
  const html = await (await fetch(`${base}/`)).text();
  const sources = new Set<string>();
  for (const match of html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)) sources.add(match[1] ?? '');
  for (const match of html.matchAll(/<link[^>]*rel="modulepreload"[^>]*href="([^"]+)"/g)) {
    sources.add(match[1] ?? '');
  }
  for (const match of html.matchAll(
    /<link[^>]*href="([^"]+\.js)"[^>]*rel="(?:modulepreload|preload)"/g,
  )) {
    sources.add(match[1] ?? '');
  }
  let raw = 0;
  let gzip = 0;
  for (const source of sources) {
    if (source === '') continue;
    const bytes = new Uint8Array(
      await (await fetch(new URL(source.replaceAll('&amp;', '&'), base))).arrayBuffer(),
    );
    raw += bytes.length;
    gzip += gzipSync(bytes).length;
  }
  return { raw, gzip };
}

/** Resident memory of whatever listens on `port`, with its children. */
/**
 * The memory of the server listening on `port`. On macOS this is the physical
 * footprint: the resident size still counts memory the process has given back
 * until the system reclaims it, so it swings with what else the machine does.
 */
function memory(port: number): number {
  const lsof = spawnSync('lsof', ['-nP', `-iTCP:${String(port)}`, '-sTCP:LISTEN', '-t'], {
    encoding: 'utf8',
  });
  const pids = lsof.stdout.split('\n').filter((line) => line !== '');
  let bytes = 0;
  for (const pid of pids) {
    if (os.platform() === 'darwin') {
      const footprint = spawnSync('footprint', ['-p', pid], { encoding: 'utf8' });
      const match = /phys_footprint:\s+([\d.]+)\s+(B|KB|MB|GB)/.exec(footprint.stdout);
      if (match === null) throw new Error(`footprint reported nothing for process ${pid}`);
      const units = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 } as const;
      bytes += Number(match[1]) * units[match[2] as keyof typeof units];
    } else {
      const ps = spawnSync('ps', ['-o', 'rss=', '-p', pid], { encoding: 'utf8' });
      bytes += (Number(ps.stdout.trim()) || 0) * 1024;
    }
  }
  return bytes;
}

async function directorySize(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) total += (await stat(path.join(entry.parentPath, entry.name))).size;
  }
  return total;
}

type Measured = {
  server: string;
  memoryIdle: number;
  memoryLoaded: number;
  memoryRested: number;
  startup: number;
  scenarios: Record<string, { load: Load; single: Load; timing: Timing }>;
  bundle: { raw: number; gzip: number };
};

async function measure(server: Server): Promise<Measured> {
  console.log(`\n== ${server.name}`);
  const started = performance.now();
  const child = start(server);
  try {
    await waitUntilReady(server.port);
    const startup = (performance.now() - started) / 1000;
    const base = `http://127.0.0.1:${String(server.port)}`;
    const memoryIdle = memory(server.port);
    const scenarios: Measured['scenarios'] = {};
    let peak = memoryIdle;
    for (const scenario of SCENARIOS) {
      const url = `${base}${scenario.path}`;
      wrk(url, CONNECTIONS, THREADS, WARMUP_SECONDS);
      const sampler = setInterval(() => {
        peak = Math.max(peak, memory(server.port));
      }, 2000);
      const load = await wrkAsync(url, CONNECTIONS, THREADS, LOAD_SECONDS);
      clearInterval(sampler);
      peak = Math.max(peak, memory(server.port));
      const single = wrk(url, 1, 1, SINGLE_SECONDS);
      const timing = await timings(url, scenario);
      console.log(
        `${scenario.path.padEnd(10)} ${load.requestsPerSecond.toFixed(0).padStart(8)} req/s  avg ${(load.latencyAverage * 1000).toFixed(2)} ms  p99 ${(load.latencyP99 * 1000).toFixed(2)} ms  single ${(single.latencyAverage * 1000).toFixed(2)} ms  first byte ${(timing.firstByte * 1000).toFixed(1)} ms  errors ${String(load.errors)}`,
      );
      scenarios[scenario.path] = { load, single, timing };
    }
    // Servers that give memory back when idle get the chance to.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const memoryRested = memory(server.port);
    const bundle = await firstLoadJavaScript(server.port);
    return {
      server: server.name,
      memoryIdle,
      memoryLoaded: peak,
      memoryRested,
      startup,
      scenarios,
      bundle,
    };
  } finally {
    await stop(child);
  }
}

function table(
  results: Measured[],
  builds: Record<string, number>,
  outputs: Record<string, number>,
): string {
  const names = results.map((result) => result.server);
  const row = (label: string, values: string[]): string => `| ${label} | ${values.join(' | ')} |`;
  const lines = [
    row('Metric', names),
    row(
      '---',
      names.map(() => '---:'),
    ),
  ];
  const ms = (value: number): string => `${(value * 1000).toFixed(2)} ms`;
  for (const scenario of SCENARIOS) {
    lines.push(
      row(
        `${scenario.label}: requests/s`,
        results.map((result) =>
          (result.scenarios[scenario.path]?.load.requestsPerSecond ?? 0).toLocaleString('en', {
            maximumFractionDigits: 0,
          }),
        ),
      ),
    );
    lines.push(
      row(
        `… average / p99 latency under load`,
        results.map((result) => {
          const load = result.scenarios[scenario.path]?.load;
          return load === undefined ? '' : `${ms(load.latencyAverage)} / ${ms(load.latencyP99)}`;
        }),
      ),
    );
    lines.push(
      row(
        `… single request`,
        results.map((result) => ms(result.scenarios[scenario.path]?.single.latencyAverage ?? 0)),
      ),
    );
  }
  for (const scenario of SCENARIOS.filter((candidate) => candidate.streamed !== undefined)) {
    lines.push(
      row(
        `${scenario.label}: headers / first byte / first content / last byte`,
        results.map((result) => {
          const timing = result.scenarios[scenario.path]?.timing;
          return timing === undefined
            ? ''
            : [timing.headers, timing.firstByte, timing.firstContent, timing.lastByte]
                .map(ms)
                .join(' / ');
        }),
      ),
    );
  }
  const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(0)} MB`;
  lines.push(
    row(
      'Memory: idle / peak under load / 3 s after',
      results.map(
        (result) =>
          `${mb(result.memoryIdle)} / ${mb(result.memoryLoaded)} / ${mb(result.memoryRested)}`,
      ),
    ),
  );
  lines.push(
    row(
      'Startup until first response',
      results.map((result) => `${result.startup.toFixed(2)} s`),
    ),
  );
  lines.push(
    row(
      'First-load JavaScript (gzip)',
      results.map((result) => `${(result.bundle.gzip / 1024).toFixed(1)} KB`),
    ),
  );
  lines.push(
    row(
      'Build time (median)',
      results.map((result) => `${(builds[result.server.split(' ')[0] ?? ''] ?? 0).toFixed(2)} s`),
    ),
  );
  lines.push(
    row(
      'Build output on disk',
      results.map((result) => mb(outputs[result.server.split(' ')[0] ?? ''] ?? 0)),
    ),
  );
  return lines.join('\n');
}

async function main(): Promise<void> {
  if (spawnSync('wrk', ['--version']).error !== undefined) throw new Error('wrk is not installed');
  await syncPages();

  run('cargo', ['build', '--release', '-p', 'spark-framework', '--bin', 'spark'], REPOSITORY);
  const sparkBinary = path.join(REPOSITORY, 'target/release/spark');
  run('pnpm', ['--filter', '@jaldis/spark', 'build'], REPOSITORY);

  const sparkDirectory = path.join(ROOT, 'spark');
  const builds = {
    Spark: await timeBuild('Spark', path.join(sparkDirectory, '.build'), () => {
      run('pnpm', ['exec', 'spark', 'build'], sparkDirectory, { SPARK_BINARY: sparkBinary });
    }),
  };
  const outputs = {
    Spark: await directorySize(path.join(sparkDirectory, '.build/production/')),
  };

  const servers: Server[] = [
    {
      name: `Spark (${String(os.cpus().length)} isolates)`,
      port: 3311,
      command: sparkBinary,
      arguments: ['start', '--port', '3311', '--host', '127.0.0.1'],
      cwd: sparkDirectory,
    },
    {
      name: 'Spark (1 isolate)',
      port: 3312,
      command: sparkBinary,
      arguments: ['start', '--port', '3312', '--host', '127.0.0.1', '--isolates', '1'],
      cwd: sparkDirectory,
    },
  ];
  // The cards' data source, a process of its own so its timers never share an
  // event loop with the measurements.
  const dataSource = spawn(process.execPath, [path.join(ROOT, 'delay-server.ts'), '3399'], {
    stdio: 'inherit',
  });
  const results: Measured[] = [];
  try {
    await waitUntilReady(3399, '/?ms=0');
    for (const server of servers) results.push(await measure(server));
  } finally {
    await stop(dataSource);
  }

  const environment = `${os.cpus()[0]?.model ?? 'unknown CPU'}, ${String(os.cpus().length)} cores, ${(os.totalmem() / 1024 ** 3).toFixed(0)} GB, ${os.type()} ${os.release()}, Node.js ${process.version}`;
  const markdown = [
    `Measured ${new Date().toISOString().slice(0, 10)} on ${environment}.`,
    `wrk with ${String(THREADS)} threads and ${String(CONNECTIONS)} connections for ${String(LOAD_SECONDS)} s per page after ${String(WARMUP_SECONDS)} s of warm-up; single request: 1 connection for ${String(SINGLE_SECONDS)} s; first and last byte: median of ${String(TIMED_REQUESTS)} sequential requests.`,
    '',
    table(results, builds, outputs),
    '',
  ].join('\n');
  await mkdir(path.join(ROOT, 'results'), { recursive: true });
  const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
  await writeFile(
    path.join(ROOT, `results/${stamp}.json`),
    JSON.stringify({ environment, builds, outputs, results }, null, 2),
  );
  await writeFile(path.join(ROOT, `results/${stamp}.md`), markdown);
  console.log(`\n${markdown}`);
}

await main();
