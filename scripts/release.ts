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

// Release chores, run with `node scripts/release.ts <command>`:
//
//   version <x.y.z>                 set the version everywhere and date the changelog
//   check <tag>                     verify that everything carries the tag's version
//   platform <platform> <binary>    make the npm package of a prebuilt binary
//   attach-platforms                make @jaldis/spark depend on those packages
//   notes <x.y.z>                   print the version's changelog section
//
// All of Spark's packages and crates are released together, at one version.

import { chmod, copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

/** The npm packages that are released. */
const NPM_PACKAGES = ['packages/spark', 'packages/create-spark'];

const LICENCES = ['LICENSE-MIT', 'LICENSE-APACHE'];

/** Prebuilt server binaries, by npm platform name, as Node reports `process.platform-arch`. */
export const PLATFORMS: Record<string, { os: string; cpu: string; libc?: string }> = {
  'darwin-arm64': { os: 'darwin', cpu: 'arm64' },
  'darwin-x64': { os: 'darwin', cpu: 'x64' },
  'linux-x64-gnu': { os: 'linux', cpu: 'x64', libc: 'glibc' },
  'linux-arm64-gnu': { os: 'linux', cpu: 'arm64', libc: 'glibc' },
};

class ReleaseError extends Error {
  override name = 'ReleaseError';
}

type Manifest = Record<string, unknown> & { version?: unknown };

async function readJson(file: string): Promise<Manifest> {
  return JSON.parse(await readFile(path.join(root, file), 'utf8')) as Manifest;
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await writeFile(path.join(root, file), `${JSON.stringify(value, null, 2)}\n`);
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** The workspace version in Cargo.toml, which every crate inherits. */
function cargoVersion(cargo: string): string | undefined {
  const section = /\[workspace\.package\]([\s\S]*?)(?:\n\[|$)/.exec(cargo)?.[1] ?? '';
  return /^version\s*=\s*"([^"]+)"/m.exec(section)?.[1];
}

async function setVersion(version: string): Promise<void> {
  if (!SEMVER.test(version)) throw new ReleaseError(`${version} is not a version`);
  for (const directory of NPM_PACKAGES) {
    const file = `${directory}/package.json`;
    const manifest = await readJson(file);
    await writeJson(file, { ...manifest, version });
  }
  const cargoFile = path.join(root, 'Cargo.toml');
  const cargo = await readFile(cargoFile, 'utf8');
  // The workspace version, and the version requirements between the crates.
  const updated = cargo
    .replace(/(\[workspace\.package\][\s\S]*?\nversion\s*=\s*")[^"]+(")/, `$1${version}$2`)
    .replace(
      /^(spark-[a-z]+ = \{ path = "crates\/spark-[a-z]+", version = ")[^"]+(" \})$/gm,
      `$1${version}$2`,
    );
  await writeFile(cargoFile, updated);

  const changelogFile = path.join(root, 'CHANGELOG.md');
  const changelog = await readFile(changelogFile, 'utf8');
  if (!changelog.includes('## [Unreleased]')) {
    throw new ReleaseError('CHANGELOG.md has no [Unreleased] section to release');
  }
  const date = new Date().toISOString().slice(0, 10);
  await writeFile(
    changelogFile,
    changelog.replace('## [Unreleased]', `## [Unreleased]\n\n## [${version}] - ${date}`),
  );
  console.log(
    `Set ${version} everywhere; run cargo check to update Cargo.lock, then commit and tag v${version}.`,
  );
}

async function check(tag: string): Promise<void> {
  const version = tag.replace(/^v/, '');
  const found: string[] = [];
  for (const directory of NPM_PACKAGES) {
    const manifest = await readJson(`${directory}/package.json`);
    if (manifest.version !== version) found.push(`${directory}: ${String(manifest.version)}`);
  }
  const cargo = await readFile(path.join(root, 'Cargo.toml'), 'utf8');
  const crates = cargoVersion(cargo);
  if (crates !== version) found.push(`Cargo.toml: ${String(crates)}`);
  const changelog = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
  if (!changelog.includes(`## [${version}]`)) found.push(`CHANGELOG.md: no section for ${version}`);
  if (found.length > 0) {
    throw new ReleaseError(`the tag says ${version}, but:\n  ${found.join('\n  ')}`);
  }
  console.log(`Everything is at ${version}.`);
}

/** Write `packages/spark-<platform>`: the binary, and a manifest npm installs only there. */
async function platform(name: string, binary: string): Promise<void> {
  const target = PLATFORMS[name];
  if (target === undefined) {
    throw new ReleaseError(`${name} is not one of ${Object.keys(PLATFORMS).join(', ')}`);
  }
  const { version } = await readJson('packages/spark/package.json');
  const directory = `packages/spark-${name}`;
  await mkdir(path.join(root, directory, 'bin'), { recursive: true });
  const installed = path.join(root, directory, 'bin', 'spark');
  await copyFile(path.resolve(binary), installed);
  await chmod(installed, 0o755);
  // npm leaves symlinks out of packages, so the licence texts are copied.
  for (const licence of LICENCES) {
    await copyFile(path.join(root, licence), path.join(root, directory, licence));
  }
  await writeJson(`${directory}/package.json`, {
    name: `@jaldis/spark-${name}`,
    version,
    description: `The Spark server for ${name}; installed by @jaldis/spark`,
    license: 'MIT OR Apache-2.0',
    repository: { type: 'git', url: 'git+https://github.com/jaldisdev/spark.git' },
    os: [target.os],
    cpu: [target.cpu],
    ...(target.libc === undefined ? {} : { libc: [target.libc] }),
    files: ['bin', ...LICENCES],
  });
  console.log(`Wrote ${directory} with ${path.basename(binary)}.`);
}

/**
 * Make @jaldis/spark depend on every platform package that was built. Only
 * in the release job: until they are published, nothing could install them.
 */
async function attachPlatforms(): Promise<void> {
  const built = (await readdir(path.join(root, 'packages')))
    .filter((entry) => entry.startsWith('spark-'))
    .map((entry) => entry.slice('spark-'.length))
    .filter((name) => name in PLATFORMS);
  if (built.length === 0) throw new ReleaseError('no platform packages were built');
  const file = 'packages/spark/package.json';
  const manifest = await readJson(file);
  const version = String(manifest.version);
  await writeJson(file, {
    ...manifest,
    optionalDependencies: Object.fromEntries(
      built.map((name) => [`@jaldis/spark-${name}`, version]),
    ),
  });
  console.log(`@jaldis/spark now installs the server for ${built.join(', ')}.`);
}

/** The changelog section of `version`, for the GitHub release. */
async function notes(version: string): Promise<void> {
  const changelog = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
  const start = changelog.indexOf(`## [${version}]`);
  if (start === -1) throw new ReleaseError(`CHANGELOG.md has no section for ${version}`);
  const body = changelog.slice(changelog.indexOf('\n', start) + 1);
  const end = body.search(/^## \[/m);
  console.log((end === -1 ? body : body.slice(0, end)).trim());
}

async function main(arguments_: readonly string[]): Promise<void> {
  const [command, first, second] = arguments_;
  switch (command) {
    case 'version':
      return setVersion(first ?? '');
    case 'check':
      return check(first ?? '');
    case 'platform':
      return platform(first ?? '', second ?? '');
    case 'attach-platforms':
      return attachPlatforms();
    case 'notes':
      return notes(first ?? '');
    default:
      throw new ReleaseError(
        'usage: node scripts/release.ts version|check|platform|attach-platforms|notes …',
      );
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof ReleaseError ? `release: ${error.message}` : error);
  process.exitCode = 1;
}
