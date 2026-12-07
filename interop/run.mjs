import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';

const [rust, ts] = process.argv.slice(2);
const require = createRequire(path.join(ts, 'package.json'));
const { PostgreSqlContainer } = require('@testcontainers/postgresql');
const { RabbitMQContainer } = require('@testcontainers/rabbitmq');
const amqp = require('amqplib');
const pg = require('pg');
const { create, toBinary, fromBinary } = require('@bufbuild/protobuf');
const load = (name) => import(pathToFileURL(path.join(ts, 'dist', name)).href);
const { EventSchema } = await load('contracts/generated/service/v1/events_pb.js');
const { declareTopology, publishConfirmed, publishEvent } = await load('adapters/outbound/rabbitmq/messaging.js');
const { processDelivery } = await load('adapters/inbound/messaging/consumer.js');
const { verifyBrokerIdentity, verifyRetryPolicy, verifyNoExtraBindings } = await load('adapters/inbound/messaging/policy.js');
const { enqueue, dispatchOne, inInboxTransaction } = await load('adapters/outbound/postgres/messaging.js');
const { HandlerFailure } = await load('application/messaging/ports.js');
const binary = Buffer.from([0, 128, 255]);
const payload = (id, type) => Buffer.from(toBinary(EventSchema, create(EventSchema, { eventId: id, topic: type, payload: binary })));
function check(event, id, type) {
  assert.equal(event.id, id);
  assert.equal(event.type, type);
  const decoded = fromBinary(EventSchema, event.payload);
  assert.equal(decoded.eventId, id);
  assert.equal(decoded.topic, type);
  assert.deepEqual(Buffer.from(decoded.payload), binary);
}
function runRust(stage, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('cargo', ['test', '--locked', '--test', 'interop_harness', '--', '--exact', 'interop', '--nocapture'], { cwd: rust, env: { ...process.env, ...env, INTEROP_STAGE: stage }, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`Rust interop ${stage} failed: ${signal ?? code}`)));
  });
}
async function get(channel, queue) {
  for (let i = 0; i < 100; i++) {
    const message = await channel.get(queue, { noAck: false });
    if (message) return message;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${queue}`);
}
let postgres, rabbit, pool, connection, channel;
try {
  postgres = await new PostgreSqlContainer('postgres:17.2-alpine').start();
  rabbit = await new RabbitMQContainer('rabbitmq:4.1.0-management-alpine')
    .withEnvironment({ RABBITMQ_DEFAULT_USER: 'interop', RABBITMQ_DEFAULT_PASS: 'interop-password' }).start();
  const policy = await rabbit.exec(['rabbitmqctl', 'set_policy', 'interop-retry', '^service\\..*\\.messages\\.retry$', '{"dead-letter-strategy":"at-least-once","overflow":"reject-publish","dead-letter-exchange":""}', '--apply-to', 'quorum_queues']);
  assert.equal(policy.exitCode, 0, 'retry policy installed');
  const url = new URL(rabbit.getAmqpUrl());
  url.username = 'interop'; url.password = 'interop-password';
  const management = `http://interop:interop-password@${rabbit.getHost()}:${rabbit.getMappedPort(15672)}`;
  const env = { INTEROP_AMQP: url.toString(), INTEROP_MANAGEMENT: management, INTEROP_POSTGRES: postgres.getConnectionUri() };
  pool = new pg.Pool({ connectionString: env.INTEROP_POSTGRES });
  await pool.query(await readFile(path.join(ts, 'migrations/001_messaging.sql'), 'utf8'));
  await pool.query('CREATE TABLE interop_ts_effects (id text PRIMARY KEY)');
  const connectionName = randomUUID();
  connection = await amqp.connect(env.INTEROP_AMQP, { clientProperties: { connection_name: connectionName } });
  channel = await connection.createConfirmChannel();
  await verifyBrokerIdentity(management, connectionName, '/');
  const bindings = ['interop.to-ts'];
  await declareTopology(channel, 'interop-ts', bindings, () => verifyNoExtraBindings(management, '/', 'interop-ts', bindings), 60000);
  await declareTopology(channel, 'interop-observer', bindings, () => verifyNoExtraBindings(management, '/', 'interop-observer', bindings), 60000);
  const verifyRetrySafety = async () => {
    await verifyBrokerIdentity(management, connectionName, '/');
    await verifyRetryPolicy(management, '/', 'interop-ts');
  };
  await runRust('setup', env);
  const received = await get(channel, 'service.interop-ts.messages');
  const observer = await get(channel, 'service.interop-observer.messages');
  check({ id: received.properties.messageId, type: received.properties.type, payload: received.content }, 'rust-event', 'interop.to-ts');
  assert.deepEqual(observer.content, received.content);
  assert.equal(observer.properties.messageId, 'rust-event');
  assert.equal(observer.properties.type, 'interop.to-ts');
  channel.ack(observer);
  const publish = (...args) => publishConfirmed(channel, ...args);
  const handle = (event) => inInboxTransaction(pool, event, async (client, item) => {
    check(item, 'rust-event', 'interop.to-ts');
    await client.query('INSERT INTO interop_ts_effects (id) VALUES ($1)', [item.id]);
  });
  await processDelivery(channel, received, 'interop-ts', 3, { handle, publish, reportFailure() {} }, verifyRetrySafety);
  await publishEvent(channel, { id: 'rust-event', type: 'interop.to-ts', payload: received.content });
  await processDelivery(channel, await get(channel, 'service.interop-ts.messages'), 'interop-ts', 3, { handle, publish, reportFailure() {} }, verifyRetrySafety);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM interop_ts_effects')).rows[0].count, 1);
  const event = { id: 'ts-event', type: 'interop.to-rust', payload: payload('ts-event', 'interop.to-rust') };
  const client = await pool.connect();
  try { await client.query('BEGIN'); await enqueue(client, event); await client.query('COMMIT'); } finally { client.release(); }
  assert.equal(await dispatchOne(pool, (item) => publishEvent(channel, item)), true);
  await publishEvent(channel, event);
  for (const id of ['ts-retry', 'rust-retry']) {
    await publishConfirmed(channel, '', 'service.interop-ts.messages', payload(id, 'interop.to-rust'), { messageId: id, type: 'interop.to-rust', headers: { trace: 'preserved' } });
    await processDelivery(channel, await get(channel, 'service.interop-ts.messages'), 'interop-ts', 3, { publish, reportFailure() {}, handle: async () => { throw new HandlerFailure(new Error('intentional')); } }, verifyRetrySafety);
    const retry = await get(channel, 'service.interop-ts.messages.retry');
    assert.equal(retry.properties.headers['x-service-retry-count'], 1);
    await publishConfirmed(channel, '', 'service.interop-rust.messages', retry.content, retry.properties);
    channel.ack(retry);
  }
  await runRust('consume', env);
  const retry = await get(channel, 'service.interop-ts.messages');
  assert.equal(retry.properties.headers['x-service-retry-count'], 2);
  assert.equal(retry.properties.headers.trace, 'preserved');
  check({ id: retry.properties.messageId, type: retry.properties.type, payload: retry.content }, 'rust-retry', 'interop.to-rust');
  let handled = false;
  await processDelivery(channel, retry, 'interop-ts', 3, { publish, reportFailure() {}, handle: async () => { handled = true; } }, verifyRetrySafety);
  assert.equal(handled, true, 'TypeScript accepts Rust retry header');
  console.log('Rust/TypeScript broker and database interoperability passed');
} finally {
  if (channel) await channel.close();
  if (connection) await connection.close();
  if (pool) await pool.end();
  if (rabbit) await rabbit.stop();
  if (postgres) await postgres.stop();
}
