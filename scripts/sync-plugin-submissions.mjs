import { execFile } from 'node:child_process';
import { appendFile, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { writeFormattedJson } from './lib/json-file.mjs';
import {
  loadMergedSubmissionRequest,
  syncMergedSubmissions,
} from './lib/plugin-submission-sync.mjs';

const execFileAsync = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const paths = {
  catalog: join(root, 'packages/catalog/src/community.generated.json'),
  registry: join(root, 'apps/server/src/installable-slugs.generated.json'),
  sources: join(root, 'packages/catalog/src/community.sources.json'),
  submissions: join(root, 'submissions'),
};

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const writeOutput = async (values) => {
  if (!process.env.GITHUB_OUTPUT) return;
  await appendFile(
    process.env.GITHUB_OUTPUT,
    Object.entries(values)
      .map(([key, value]) => `${key}=${String(value)}\n`)
      .join(''),
  );
};
const gitCommit = async (path) => {
  const { stdout } = await execFileAsync(
    'git',
    ['log', '--diff-filter=A', '--format=%H%x09%aI', '-1', '--', path],
    { cwd: root },
  );
  const [sha, date] = stdout.trim().split('\t');
  return { date, sha };
};

if (process.env.GITHUB_REPOSITORY !== 'dsh-pub/dsh-pub') {
  throw new Error('GITHUB_REPOSITORY must be dsh-pub/dsh-pub.');
}

const names = (await readdir(paths.submissions))
  .filter((name) => /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?--[a-z0-9._-]+\.json$/.test(name))
  .sort();
const { changed, communityCatalog, communitySources, deferred, registry } =
  await syncMergedSubmissions({
    initial: {
      communityCatalog: await readJson(paths.catalog),
      communitySources: await readJson(paths.sources),
      registry: await readJson(paths.registry),
    },
    loadRequest: async (path) =>
      loadMergedSubmissionRequest({
        content: await readFile(join(root, path), 'utf8'),
        fetch,
        gitCommit,
        path,
        token: process.env.GITHUB_TOKEN,
      }),
    paths: names.map((name) => `submissions/${name}`),
    fetch,
    token: process.env.GITHUB_TOKEN,
  });

for (const path of deferred) {
  console.warn(`::warning file=${path}::Submission source is unavailable; retained for retry.`);
}

if (changed) {
  await writeFormattedJson(paths.catalog, communityCatalog);
  await writeFormattedJson(paths.sources, communitySources);
  await writeFormattedJson(paths.registry, registry);
  await execFileAsync(
    process.execPath,
    ['--experimental-strip-types', join(root, 'apps/dsh-plugin/scripts/generate-catalog.ts')],
    { cwd: root },
  );
}
await writeOutput({ changed });
console.log(JSON.stringify({ changed, deferred, submissions: names.length }));
