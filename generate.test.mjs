import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, readlink, readdir, rm, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('./', import.meta.url));
const generator = join(root, 'generate.mjs');
const template = join(root, 'template');
const run = (...args) => spawnSync(process.execPath, [generator, ...args], { encoding: 'utf8' });
const tracked = () =>
  execFileSync('git', ['ls-files', '-z', '--', '.'], { cwd: template, encoding: 'utf8' }).split('\0').filter(Boolean);

async function files(dir, prefix = '') {
  const out = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await files(dir, rel)));
    else out.push(rel);
  }
  return out;
}

test('generates independent services and rejects unsafe inputs and existing destinations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'service-generator-'));
  try {
    for (const name of ['orders-api', 'billing-api']) {
      const result = run(name, 'example-owner', join(dir, name));
      assert.equal(result.status, 0, result.stderr);
      const pkg = JSON.parse(await readFile(join(dir, name, 'package.json'), 'utf8'));
      assert.equal(pkg.name, name);
      assert.equal(pkg.author, 'example-owner');
    }
    for (const name of ['../escape', 'UPPER', '-bad', 'bad--name', 'a'.repeat(215)]) {
      assert.notEqual(run(name, 'owner', join(dir, 'invalid')).status, 0, name);
    }
    for (const owner of ['', '../owner', '-owner', 'owner--bad']) {
      assert.notEqual(run('valid', owner, join(dir, 'invalid')).status, 0, owner);
    }
    const occupied = join(dir, 'occupied');
    await mkdir(occupied);
    assert.notEqual(run('valid', 'owner', occupied).status, 0);
    assert.notEqual(run('valid', 'owner').status, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('two generated services derive distinct queue identities from their names', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'service-generator-'));
  const env = {
    SERVICE_DATABASE_URL: 'postgres://user:secret@db:5432/service',
    SERVICE_RABBITMQ_URL: 'amqp://user:secret@mq:5672/%2f',
    SERVICE_RABBITMQ_MANAGEMENT_URL: 'http://user:secret@mq:15672',
    SERVICE_OTLP_ENDPOINT: 'http://collector:4318',
  };
  try {
    const queues = [];
    for (const name of ['orders-api', 'billing-api']) {
      const service = join(dir, name);
      assert.equal(run(name, 'example-owner', service).status, 0);
      const { loadConfig } = await import(pathToFileURL(join(service, 'src/config.ts')).href);
      const { queueNames } = await import(pathToFileURL(join(service, 'src/application/messaging/contract.ts')).href);
      const { identity } = loadConfig(env);
      assert.equal(identity, name);
      queues.push(queueNames(identity));
    }
    const [orders, billing] = queues;
    assert.equal(orders.primary, 'service.orders-api.messages');
    for (const kind of ['primary', 'retry', 'dead']) assert.notEqual(orders[kind], billing[kind], kind);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a generated service holds every tracked template file unchanged, links kept relative', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'service-generator-'));
  try {
    const service = join(dir, 'orders-api');
    assert.equal(run('orders-api', 'example-owner', service).status, 0);
    const expected = tracked();
    for (const rel of ['.github/workflows/quality.yml', '.githooks/pre-commit', 'AGENTS.md', 'guards/run.py',
      '.dependency-cruiser.cjs', '.agent/skills/deterministic-guards/SKILL.md', 'pnpm-lock.yaml']) {
      assert.ok(expected.includes(rel), `${rel} is not tracked in template/`);
    }
    for (const rel of expected) {
      const source = await lstat(join(template, rel));
      const copied = await lstat(join(service, rel));
      if (source.isSymbolicLink()) {
        assert.ok(copied.isSymbolicLink(), `${rel} must stay a link`);
        assert.equal(await readlink(join(service, rel)), await readlink(join(template, rel)), rel);
      } else if (rel !== 'package.json') {
        assert.deepEqual(await readFile(join(service, rel)), await readFile(join(template, rel)), rel);
      }
    }
    const present = (await files(service)).filter((rel) => !expected.includes(rel));
    assert.deepEqual(present, [], 'files the template does not track were copied');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('workflow copies share their triggers and pin the same versions of every action', async () => {
  const pins = async (path) => {
    const out = new Map();
    for (const match of (await readFile(path, 'utf8')).matchAll(/uses:\s*([^@\s]+)@(\S+)/g)) {
      assert.ok(!out.has(match[1]) || out.get(match[1]) === match[2], `${path}: ${match[1]} is pinned to two refs`);
      out.set(match[1], match[2]);
    }
    return out;
  };
  const triggers = async (path) => (await readFile(path, 'utf8')).match(/^on:\n(?:[ \t#].*\n|\n)*/m)?.[0];
  const workflows = join(root, '.github', 'workflows');
  for (const name of await readdir(join(template, '.github', 'workflows'))) {
    const on = await triggers(join(workflows, name));
    assert.ok(on, `${name}: no on: block`);
    assert.equal(await triggers(join(template, '.github', 'workflows', name)), on, `${name}: triggers differ between .github/ and template/.github/`);
    const ours = await pins(join(workflows, name));
    for (const [action, ref] of await pins(join(template, '.github', 'workflows', name))) {
      assert.equal(ours.get(action), ref, `${name}: ${action} differs between .github/ and template/.github/`);
    }
  }
});

test('Stryker ignores every tracked link to a directory, which its sandbox copy cannot handle', async () => {
  // NUL-delimited, so Git never quotes paths with special or non-ASCII characters.
  const tracked = execFileSync('git', ['ls-files', '-sz', '--', '.'], { cwd: template, encoding: 'utf8' })
    .split('\0').filter((entry) => entry.startsWith('120000 ')).map((entry) => entry.slice(entry.indexOf('\t') + 1));
  const { default: config } = await import(pathToFileURL(join(template, 'stryker.config.mjs')).href);
  // Patterns are expected to be plain top-level folder names. Stryker reads them
  // gitignore-style, so a negated (!) pattern would need a stricter check here.
  const ignored = config.ignorePatterns ?? [];
  assert.ok(ignored.every((pattern) => !/[!*?[\\]/.test(pattern) && !pattern.includes('/')), 'ignorePatterns must be plain top-level folder names');
  for (const link of tracked) {
    const target = await stat(join(template, link)).catch((error) => {
      if (error.code === 'ENOENT') assert.fail(`${link} is a broken link`);
      throw error;
    });
    if (!target.isDirectory()) continue;
    assert.ok(ignored.some((pattern) => link === pattern || link.startsWith(`${pattern}/`)),
      `${link} links to a directory; add its top folder to ignorePatterns in template/stryker.config.mjs`);
  }
});

test('Stryker names its test runner plugin, which its default search cannot find under pnpm', async () => {
  const { default: config } = await import(pathToFileURL(join(template, 'stryker.config.mjs')).href);
  assert.ok((config.plugins ?? []).includes(`@stryker-mutator/${config.testRunner}-runner`),
    'list the test runner plugin in plugins in template/stryker.config.mjs');
});
