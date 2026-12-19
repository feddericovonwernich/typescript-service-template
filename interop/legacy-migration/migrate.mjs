// Moves a stopped legacy Rust service's broker and outbox state onto the shared
// topology (docs/MESSAGING-CONTRACT.md, ADR-008). Each step refuses rather than
// guess. A legacy message is acknowledged only after the broker confirms and
// routes its copy, which keeps the ID, type, bytes and other properties.
// Legacy services set only x-service-retry-count; the broker adds x-death
// records when the legacy retry queue expires a message. The copy keeps the
// retry count (as an integer, possibly re-encoded narrower) and drops the
// broker's death records; any other header stops the run.

export const LEGACY_QUEUES = Object.freeze({
  primary: 'service.messages',
  retry: 'service.messages.retry',
  dead: 'service.messages.dead',
});

const PROPERTIES = ['contentType', 'contentEncoding', 'headers', 'deliveryMode', 'priority', 'correlationId',
  'replyTo', 'expiration', 'messageId', 'timestamp', 'type', 'userId', 'appId'];

const BROKER_DEATH_HEADERS = new Set(['x-death', 'x-first-death-exchange', 'x-first-death-queue', 'x-first-death-reason',
  'x-last-death-exchange', 'x-last-death-queue', 'x-last-death-reason']);

function headerProblem(headers = {}) {
  for (const [key, value] of Object.entries(headers)) {
    if (BROKER_DEATH_HEADERS.has(key)) continue;
    if (key === 'x-service-retry-count' && Number.isInteger(value) && value >= 0 && value <= 255) continue;
    return `unsupported header ${key}`;
  }
  return undefined;
}

// The current Rust and TypeScript envelope rules.
export function envelopeProblem(id, type) {
  if (!id || Buffer.byteLength(id) > 255 || id.includes('\0')) return 'invalid message ID';
  if (!type || Buffer.byteLength(type) > 255 || /[\0*#]/.test(type)) return 'invalid event type';
  return undefined;
}

function managementRequest(managementUrl) {
  const base = new URL(managementUrl);
  const authorization = `Basic ${Buffer.from(`${decodeURIComponent(base.username)}:${decodeURIComponent(base.password)}`).toString('base64')}`;
  base.username = '';
  base.password = '';
  return async (path) => {
    const response = await fetch(new URL(path, base), { headers: { authorization } });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`RabbitMQ management request failed: ${response.status}`);
    return response.json();
  };
}

// AMQP topic matching: * is one word, # is zero or more.
export function topicMatches(pattern, key) {
  const match = (p, k) => {
    if (p.length === 0) return k.length === 0;
    if (p[0] === '#') return match(p.slice(1), k) || (k.length > 0 && match(p, k.slice(1)));
    return k.length > 0 && (p[0] === '*' || p[0] === k[0]) && match(p.slice(1), k.slice(1));
  };
  return match(pattern.split('.'), key.split('.'));
}

/**
 * Pending legacy outbox rows are published to service.events by the current Rust
 * dispatcher, as new-topology events (ADR-008). Refuse while a row would fail the
 * current envelope rules or reach no subscriber.
 */
export async function checkLegacyOutbox({ pool, managementUrl, vhost = '/' }) {
  const get = managementRequest(managementUrl);
  const { rows } = await pool.query("SELECT message_id, topic FROM outbox_messages WHERE state = 'pending' ORDER BY created_at, message_id");
  const invalid = rows.filter((row) => envelopeProblem(row.message_id, row.topic)).map((row) => row.message_id);
  if (invalid.length > 0) throw new Error(`pending outbox rows break the current envelope rules: ${invalid.join(', ')}`);
  const bindings = await get(`/api/exchanges/${encodeURIComponent(vhost)}/service.events/bindings/source`);
  if (!bindings) throw new Error('service.events does not exist; declare the subscribers first');
  const keys = bindings.filter((binding) => binding.destination_type === 'queue').map((binding) => binding.routing_key);
  const topics = [...new Set(rows.map((row) => row.topic))].sort();
  const unbound = topics.filter((topic) => !keys.some((key) => topicMatches(key, topic)));
  if (unbound.length > 0)
    throw new Error(`pending outbox topics have no subscriber binding on service.events: ${unbound.join(', ')}`);
  return { pending: rows.length, topics };
}

/**
 * Moves legacy primary and retry messages to target.primary and dead letters to
 * target.dead, then retires the legacy queues. The legacy queues are shared by
 * every legacy service on the virtual host and record no owner, so the caller
 * must confirm that exactly one legacy service used them (soleLegacyService).
 */
export async function migrateLegacyQueues({ connection, managementUrl, vhost = '/', target, soleLegacyService, verifyBroker, statisticsIntervalMs = 5000 }) {
  if (soleLegacyService !== true)
    throw new Error('confirm that exactly one legacy service used this virtual host (soleLegacyService: true); otherwise resolve ownership by hand');
  // The quiescence check trusts management statistics, so they must describe this broker and virtual host.
  if (typeof verifyBroker !== 'function') throw new Error('verifyBroker must check that managementUrl serves the AMQP connection\'s broker');
  await verifyBroker();
  const get = managementRequest(managementUrl);
  const probe = async (queue) => {
    const channel = await connection.createChannel();
    channel.on('error', () => {});
    try {
      return await channel.checkQueue(queue);
    } catch (error) {
      if (error?.code === 404) return undefined;
      throw error;
    } finally {
      await channel.close().catch(() => {});
    }
  };
  const idle = async (queue) => {
    const state = await probe(queue);
    if (!state) return undefined;
    const stats = await get(`/api/queues/${encodeURIComponent(vhost)}/${encodeURIComponent(queue)}`);
    const unacknowledged = stats?.messages_unacknowledged;
    if (!Number.isInteger(unacknowledged)) throw new Error(`no management statistics for ${queue}; cannot check for unacknowledged deliveries`);
    if (state.consumerCount > 0 || unacknowledged > 0)
      throw new Error(`${queue} still has consumers or unacknowledged deliveries; stop the legacy service first`);
    return state;
  };
  for (const queue of [target.primary, target.dead])
    if (!(await probe(queue))) throw new Error(`${queue} does not exist; declare the new service's topology first`);
  // The legacy consumer used basic.get, so a running one has no registered
  // consumer, and AMQP cannot see its unacknowledged deliveries; only management
  // statistics can. They lag by up to the broker's collection interval
  // (collect_statistics_interval, 5 s by default), so wait that long first.
  // This is a backstop: the precondition is that the legacy service has stopped,
  // and closing its connections requeues anything it had not acknowledged.
  await new Promise((resolve) => setTimeout(resolve, statisticsIntervalMs));
  const legacy = {};
  for (const [name, queue] of Object.entries(LEGACY_QUEUES)) legacy[name] = await idle(queue);

  const channel = await connection.createConfirmChannel();
  let channelError;
  channel.on('error', (error) => { channelError = error; });
  const moved = [];
  const move = async (from, to, checkEnvelope) => {
    let count = 0;
    for (let message; (message = await channel.get(from, { noAck: false })); count++) {
      const { messageId, type, headers } = message.properties;
      const problem = (headers && ('CC' in headers || 'BCC' in headers) && 'sender-selected routing headers (CC/BCC)')
        || headerProblem(headers) || (checkEnvelope && envelopeProblem(messageId, type));
      if (problem) {
        channel.nack(message, false, true);
        throw new Error(`${from} holds a message with ${problem}; resolve it by hand`);
      }
      const properties = Object.fromEntries(PROPERTIES.filter((key) => message.properties[key] !== undefined)
        .map((key) => [key, message.properties[key]]));
      if (headers) properties.headers = Object.fromEntries(Object.entries(headers).filter(([key]) => !BROKER_DEATH_HEADERS.has(key)));
      try {
        await publishConfirmed(channel, to, message.content, properties);
      } catch (error) {
        channel.nack(message, false, true);
        throw error;
      }
      channel.ack(message);
      moved.push({ from, to, messageId, type });
    }
    return count;
  };
  try {
    if (legacy.primary || legacy.retry) {
      // A legacy retry message can expire into the legacy primary queue at any moment, so repeat until both stay empty.
      for (;;) {
        const count = (legacy.retry ? await move(LEGACY_QUEUES.retry, target.primary, true) : 0)
          + (legacy.primary ? await move(LEGACY_QUEUES.primary, target.primary, true) : 0);
        const left = [legacy.retry && await probe(LEGACY_QUEUES.retry), legacy.primary && await probe(LEGACY_QUEUES.primary)];
        if (count === 0 && left.every((queue) => !queue || queue.messageCount === 0)) break;
      }
    }
    if (legacy.dead) await move(LEGACY_QUEUES.dead, target.dead, false);
    // The retry queue dead-letters into the primary queue, so it goes first.
    const retired = [];
    for (const queue of [LEGACY_QUEUES.retry, LEGACY_QUEUES.primary, LEGACY_QUEUES.dead]) {
      const state = await probe(queue);
      if (!state) continue;
      if (state.messageCount > 0 || state.consumerCount > 0) throw new Error(`${queue} is not empty and idle; not retiring it`);
      await channel.deleteQueue(queue, { ifUnused: true, ifEmpty: true });
      retired.push(queue);
    }
    return { moved, retired };
  } catch (error) {
    // Report what this run already moved; running again continues from there.
    const failure = channelError ?? error;
    failure.moved = moved;
    throw failure;
  } finally {
    await channel.close().catch(() => {});
  }
}

async function publishConfirmed(channel, queue, content, properties) {
  let returned = false;
  const onReturn = (message) => { if (message.fields.routingKey === queue && message.properties.messageId === properties.messageId) returned = true; };
  channel.on('return', onReturn);
  try {
    // RabbitMQ sends basic.return before the confirmation, so it is seen by the time this resolves.
    await new Promise((resolve, reject) => channel.sendToQueue(queue, content, { ...properties, persistent: true, mandatory: true },
      (error) => (error ? reject(error) : resolve())));
    if (returned) throw new Error(`RabbitMQ returned a message for ${queue}`);
  } finally {
    channel.removeListener('return', onReturn);
  }
}
