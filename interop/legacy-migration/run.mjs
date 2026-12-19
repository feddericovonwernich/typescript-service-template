import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { checkLegacyOutbox, migrateLegacyQueues, LEGACY_QUEUES } from './migrate.mjs';

const [legacyRust, rust, ts] = process.argv.slice(2);
const require = createRequire(path.join(ts, 'package.json'));
const { PostgreSqlContainer } = require('@testcontainers/postgresql');
const { RabbitMQContainer } = require('@testcontainers/rabbitmq');
const amqp = require('amqplib');
const pg = require('pg');
const load = (name) => import(pathToFileURL(path.join(ts, 'dist', name)).href);
const { declareTopology, publishConfirmed } = await load('adapters/outbound/rabbitmq/messaging.js');
const { verifyNoExtraBindings, verifyBrokerIdentity } = await load('adapters/inbound/messaging/policy.js');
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
  const connectionName = randomUUID();
  connection = await amqp.connect(env.MIGRATION_AMQP, { clientProperties: { connection_name: connectionName } });
  channel = await connection.createConfirmChannel();
  const pendingBefore = (await pool.query("SELECT message_id FROM outbox_messages WHERE state = 'pending' ORDER BY message_id")).rows.map((row) => row.message_id);
  assert.deepEqual(pendingBefore, ['pending-1', 'pending-2', 'pending-3']);
  // A legacy crash after publishing and before committing "sent" leaves a row both queued and pending.
  await pool.query("UPDATE outbox_messages SET state = 'pending', sent_at = NULL WHERE message_id = 'queued-1'");

  // 2. Subscribers and the new service declare the shared topology before any producer emits.
  for (const [identity, bindings] of [['billing', ['orders.created', 'orders.paid']]])
    await declareTopology(channel, identity, bindings, () => verifyNoExtraBindings(management, '/', identity, bindings), 60000);
  await runRust(rust, 'current', 'declare', env);

  // 3. Pending outbox rows: refuse while a row breaks the current envelope rules or would reach no subscriber.
  await pool.query("INSERT INTO outbox_messages (message_id, topic, payload) VALUES ('bad-topic', 'orders.#', '')");
  await assert.rejects(checkLegacyOutbox({ pool, managementUrl: management }), /envelope rules: bad-topic/);
  await pool.query("DELETE FROM outbox_messages WHERE message_id = 'bad-topic'");
  await assert.rejects(checkLegacyOutbox({ pool, managementUrl: management }), /orders\.refunded/);
  await declareTopology(channel, 'audit', ['orders.refunded'], () => verifyNoExtraBindings(management, '/', 'audit', ['orders.refunded']), 60000);
  assert.deepEqual(await checkLegacyOutbox({ pool, managementUrl: management }), { pending: 4, topics: ['orders.created', 'orders.paid', 'orders.refunded'] });

  // 4. Legacy queues.
  const orders = queueNames('orders');
  // No legacy client is connected in this harness, so most runs skip the wait for fresh statistics.
  const migrate = (options = {}) => migrateLegacyQueues({ connection, managementUrl: management, target: orders, soleLegacyService: true,
    verifyBroker: () => verifyBrokerIdentity(management, connectionName, '/'), statisticsIntervalMs: 0, ...options });
  await assert.rejects(migrate({ verifyBroker: undefined }), /verifyBroker/);
  // Statistics for another virtual host do not exist; the run must not read that as "no deliveries".
  await assert.rejects(migrate({ vhost: 'elsewhere' }), /no management statistics for service\.messages/);
  await assert.rejects(migrate({ soleLegacyService: undefined }), /exactly one legacy service/);
  await assert.rejects(migrate({ target: queueNames('nobody') }), /does not exist/);
  // A registered consumer, and a basic.get delivery not yet acknowledged (how the legacy consumer worked).
  const lingering = await connection.createChannel();
  await lingering.prefetch(1);
  await lingering.consume(LEGACY_QUEUES.dead, () => {}, { noAck: false });
  await assert.rejects(migrate(), /still has consumers/);
  await lingering.close();
  const getter = await connection.createChannel();
  assert.ok(await getter.get(LEGACY_QUEUES.dead, { noAck: false }));
  await assert.rejects(migrate({ statisticsIntervalMs: 6000 }), /consumers or unacknowledged deliveries; stop the legacy service/); // the broker's default interval is 5 s
  await getter.close(); // closing requeues the delivery; let the statistics catch up
  await new Promise((resolve) => setTimeout(resolve, 6000));
  // Messages the current services would misread stop the run where they are; an operator resolves them.
  const legacyPublish = (queue, id, type, headers) => publishConfirmed(channel, '', queue, payload(id ?? 'none'),
    { ...(id && { messageId: id }), ...(type && { type }), headers: { 'x-service-retry-count': 0, ...headers } });
  for (const [id, type, headers, refusal] of [
    [undefined, 'orders.created', {}, /invalid message ID/],
    ['wildcard', 'orders.*', {}, /invalid event type/],
    ['copied', 'orders.created', { CC: ['no-such-queue'] }, /CC\/BCC/],
    ['traced', 'orders.created', { trace: 'x' }, /unsupported header trace/],
  ]) {
    await legacyPublish(LEGACY_QUEUES.primary, id, type, headers);
    await assert.rejects(migrate(), (error) => refusal.test(error.message) && Array.isArray(error.moved));
    const left = await drain(channel, LEGACY_QUEUES.primary);
    assert.deepEqual(left.map((m) => m.properties.messageId), [id], 'only the refused message is left, and it is resolved by hand');
  }
  // A retry still waiting when the migration runs (the legacy retry TTL is one second).
  await legacyPublish(LEGACY_QUEUES.retry, 'retry-waiting', 'orders.created', { 'x-service-retry-count': 2 });
  const report = await migrate();
  assert.deepEqual(report.retired, [LEGACY_QUEUES.retry, LEGACY_QUEUES.primary, LEGACY_QUEUES.dead]);
  assert.deepEqual(report.moved.map((item) => [item.messageId ?? '(no id)', item.from, item.to]).sort(), [
    ['(no id)', LEGACY_QUEUES.dead, orders.dead], ['dead', LEGACY_QUEUES.dead, orders.dead],
    ['retry-waiting', LEGACY_QUEUES.retry, orders.primary]]);
  // What arrived, not what was sent: the same ID, type, retry count and bytes.
  const sort = (rows) => rows.sort((a, b) => a[0].localeCompare(b[0]));
  assert.deepEqual(sort((await peek(channel, orders.primary)).map(describe)), [
    ['queued-1', 'orders.created', 0, payload('queued-1')],
    ['queued-2', 'orders.paid', 0, payload('queued-2')],
    ['retried', 'orders.created', 1, payload('retried')],
    ['retry-waiting', 'orders.created', 2, payload('retry-waiting')],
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
  // No key, so a duplicate effect shows up instead of failing the handler into a retry.
  await pool.query('CREATE TABLE migration_effects (id text NOT NULL, topic text NOT NULL)');
  await runRust(rust, 'current', 'run', env);
  const effects = (await pool.query('SELECT id, topic FROM migration_effects ORDER BY id')).rows;
  // queued-1 arrives twice (moved, and republished from its pending row); the inbox applies it once.
  assert.deepEqual(effects, [
    { id: 'pending-1', topic: 'orders.created' },
    { id: 'queued-1', topic: 'orders.created' },
    { id: 'queued-2', topic: 'orders.paid' },
    { id: 'retried', topic: 'orders.created' },
    { id: 'retry-waiting', topic: 'orders.created' },
  ]);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM outbox_messages WHERE state = 'pending'")).rows[0].count, 0);
  const billing = await drain(channel, queueNames('billing').primary);
  // The contract gives no ordering guarantee across outbox rows.
  assert.deepEqual(billing.map((m) => [m.properties.messageId, m.properties.type, m.content]).sort((a, b) => a[0].localeCompare(b[0])),
    [['pending-1', 'orders.created', payload('pending-1')], ['pending-2', 'orders.paid', payload('pending-2')], ['queued-1', 'orders.created', payload('queued-1')]]);
  const audit = await drain(channel, queueNames('audit').primary);
  assert.deepEqual(audit.map((m) => [m.properties.messageId, m.content]), [['pending-3', payload('pending-3')]]);
  assert.equal((await peek(channel, orders.dead)).length, 2, 'dead letters stay for inspection');
  assert.equal((await drain(channel, orders.primary)).length, 0);
  assert.equal((await drain(channel, orders.retry)).length, 0, 'nothing failed into retry');
  console.log('Legacy Rust queue and outbox migration passed');
} finally {
  if (channel) await channel.close().catch(() => {});
  if (connection) await connection.close().catch(() => {});
  if (pool) await pool.end();
  if (rabbit) await rabbit.stop();
  if (postgres) await postgres.stop();
}
