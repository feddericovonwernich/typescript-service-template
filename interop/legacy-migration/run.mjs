import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { checkLegacyOutbox, migrateLegacyQueues, LEGACY_QUEUES } from './migrate.mjs';

const [legacyRust, rust, ts] = process.argv.slice(2);
const require = createRequire(path.join(ts, 'package.json'));
const { PostgreSqlContainer } = require('@testcontainers/postgresql');
const { RabbitMQContainer } = require('@testcontainers/rabbitmq');
const amqp = require('amqplib');
const pg = require('pg');
const load = (name) => import(pathToFileURL(path.join(ts, 'dist', name)).href);
const { declareTopology } = await load('adapters/outbound/rabbitmq/messaging.js');
const { verifyNoExtraBindings } = await load('adapters/inbound/messaging/policy.js');
const { queueNames } = await load('application/messaging/contract.js');

const payload = (id) => Buffer.concat([Buffer.from([0, 128, 255]), Buffer.from(id)]);
const cargo = process.env.MIGRATION_CARGO ?? 'cargo';
const targets = { legacy_state: process.env.MIGRATION_LEGACY_TARGET, current: process.env.MIGRATION_TARGET };
function runRust(dir, test, stage, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(cargo, ['test', '--locked', '--test', 'migration_harness', '--', '--exact', test, '--nocapture'],
      { cwd: dir, env: { ...process.env, ...env, MIGRATION_STAGE: stage, ...(targets[test] && { CARGO_TARGET_DIR: targets[test] }) }, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code, signal) => (code === 0 ? resolve() : reject(new Error(`Rust ${test} ${stage} failed: ${signal ?? code}`))));
  });
}
// Reads a queue's messages and puts them back, so later steps still see them.
async function peek(channel, queue) {
  const messages = [];
  for (let message; (message = await channel.get(queue, { noAck: false }));) messages.push(message);
  for (const message of messages) channel.nack(message, false, true);
  return messages;
}
const describe = (m) => [m.properties.messageId ?? '(no id)', m.properties.type, m.properties.headers?.['x-service-retry-count'], m.content];
async function drain(channel, queue) {
  const messages = [];
  for (let message; (message = await channel.get(queue, { noAck: false }));) { messages.push(message); channel.ack(message); }
  return messages;
}

let postgres, rabbit, pool, connection, channel;
try {
  postgres = await new PostgreSqlContainer('postgres:17.2-alpine').start();
  rabbit = await new RabbitMQContainer('rabbitmq:4.1.0-management-alpine')
    .withEnvironment({ RABBITMQ_DEFAULT_USER: 'migration', RABBITMQ_DEFAULT_PASS: 'migration-password' }).start();
  const policy = await rabbit.exec(['rabbitmqctl', 'set_policy', 'service-retry', '^service\\..*\\.messages\\.retry$', '{"dead-letter-strategy":"at-least-once","overflow":"reject-publish","dead-letter-exchange":""}', '--apply-to', 'quorum_queues']);
  assert.equal(policy.exitCode, 0, 'retry policy installed');
  const url = new URL(rabbit.getAmqpUrl());
  url.username = 'migration'; url.password = 'migration-password';
  const management = `http://migration:migration-password@${rabbit.getHost()}:${rabbit.getMappedPort(15672)}`;
  const env = { MIGRATION_AMQP: url.toString(), MIGRATION_MANAGEMENT: management, MIGRATION_POSTGRES: postgres.getConnectionUri() };
  pool = new pg.Pool({ connectionString: env.MIGRATION_POSTGRES });

  // 1. The legacy service runs, leaves state behind, and stops.
  await runRust(legacyRust, 'legacy_state', 'legacy', env);
  connection = await amqp.connect(env.MIGRATION_AMQP);
  channel = await connection.createConfirmChannel();
  const pendingBefore = (await pool.query("SELECT message_id FROM outbox_messages WHERE state = 'pending' ORDER BY message_id")).rows.map((row) => row.message_id);
  assert.deepEqual(pendingBefore, ['pending-1', 'pending-2', 'pending-3']);

  // 2. Subscribers and the new service declare the shared topology before any producer emits.
  for (const [identity, bindings] of [['billing', ['orders.created', 'orders.paid']]])
    await declareTopology(channel, identity, bindings, () => verifyNoExtraBindings(management, '/', identity, bindings), 60000);
  await runRust(rust, 'current', 'declare', env);

  // 3. Pending outbox rows: refuse while a topic would reach no subscriber.
  await assert.rejects(checkLegacyOutbox({ pool, managementUrl: management }), /orders\.refunded/);
  await declareTopology(channel, 'audit', ['orders.refunded'], () => verifyNoExtraBindings(management, '/', 'audit', ['orders.refunded']), 60000);
  assert.deepEqual(await checkLegacyOutbox({ pool, managementUrl: management }), { pending: 3, topics: ['orders.created', 'orders.paid', 'orders.refunded'] });

  // 4. Legacy queues: refuse while a legacy consumer is attached, then move and retire.
  const orders = queueNames('orders');
  const lingering = await connection.createChannel();
  await lingering.prefetch(1);
  await lingering.consume(LEGACY_QUEUES.dead, () => {}, { noAck: false });
  await assert.rejects(migrateLegacyQueues({ connection, target: orders }), /still has consumers/);
  await lingering.close();
  const report = await migrateLegacyQueues({ connection, target: orders });
  assert.deepEqual(report.retired, [LEGACY_QUEUES.retry, LEGACY_QUEUES.primary, LEGACY_QUEUES.dead]);
  assert.deepEqual(report.moved.map((item) => [item.messageId ?? '(no id)', item.to]).sort(), [
    ['(no id)', orders.dead], ['dead', orders.dead], ['queued-1', orders.primary], ['queued-2', orders.primary], ['retried', orders.primary]]);
  // What arrived, not what was sent: the same ID, type, retry count and bytes.
  const sort = (rows) => rows.sort((a, b) => a[0].localeCompare(b[0]));
  assert.deepEqual(sort((await peek(channel, orders.primary)).map(describe)), [
    ['queued-1', 'orders.created', 0, payload('queued-1')],
    ['queued-2', 'orders.paid', 0, payload('queued-2')],
    ['retried', 'orders.created', 1, payload('retried')],
  ]);
  assert.deepEqual(sort((await peek(channel, orders.dead)).map(describe)), [
    ['(no id)', 'orders.created', undefined, Buffer.from('no-id')],
    ['dead', 'orders.paid', 3, payload('dead')],
  ]);
  for (const queue of Object.values(LEGACY_QUEUES)) {
    const probe = await connection.createChannel();
    probe.on('error', () => {});
    await assert.rejects(probe.checkQueue(queue), /404/, `${queue} retired`);
  }

  // 5. The new service starts: it dispatches the legacy outbox rows and consumes its migrated queue.
  await pool.query('CREATE TABLE migration_effects (id text PRIMARY KEY, topic text NOT NULL)');
  await runRust(rust, 'current', 'run', env);
  const effects = (await pool.query('SELECT id, topic FROM migration_effects ORDER BY id')).rows;
  assert.deepEqual(effects, [
    { id: 'pending-1', topic: 'orders.created' },
    { id: 'queued-1', topic: 'orders.created' },
    { id: 'queued-2', topic: 'orders.paid' },
    { id: 'retried', topic: 'orders.created' },
  ]);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM outbox_messages WHERE state = 'pending'")).rows[0].count, 0);
  const billing = await drain(channel, queueNames('billing').primary);
  assert.deepEqual(billing.map((m) => [m.properties.messageId, m.properties.type, m.content]),
    [['pending-1', 'orders.created', payload('pending-1')], ['pending-2', 'orders.paid', payload('pending-2')]]);
  const audit = await drain(channel, queueNames('audit').primary);
  assert.deepEqual(audit.map((m) => [m.properties.messageId, m.content]), [['pending-3', payload('pending-3')]]);
  assert.equal((await peek(channel, orders.dead)).length, 2, 'dead letters stay for inspection');
  assert.equal((await drain(channel, orders.primary)).length, 0);
  console.log('Legacy Rust queue and outbox migration passed');
} finally {
  if (channel) await channel.close().catch(() => {});
  if (connection) await connection.close().catch(() => {});
  if (pool) await pool.end();
  if (rabbit) await rabbit.stop();
  if (postgres) await postgres.stop();
}
