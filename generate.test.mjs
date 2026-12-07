import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const generator = fileURLToPath(new URL('./generate.mjs', import.meta.url));
const templateLock = fileURLToPath(new URL('./template/pnpm-lock.yaml', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [generator, ...args], { encoding: 'utf8' });

test('generates independent services and rejects unsafe inputs and existing destinations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'service-generator-'));
  try {
    for (const name of ['orders-api', 'billing-api']) {
      const result = run(name, 'example-owner', join(dir, name));
      assert.equal(result.status, 0, result.stderr);
      const pkg = JSON.parse(await readFile(join(dir, name, 'package.json'), 'utf8'));
      const lock = await readFile(join(dir, name, 'pnpm-lock.yaml'), 'utf8');
      assert.equal(pkg.name, name);
      assert.equal(pkg.author, 'example-owner');
      assert.equal(lock, await readFile(templateLock, 'utf8'));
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
