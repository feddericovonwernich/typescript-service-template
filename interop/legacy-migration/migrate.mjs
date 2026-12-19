// Moves a stopped legacy Rust service's broker and outbox state onto the shared
// topology (docs/MESSAGING-CONTRACT.md). Each step refuses rather than guess:
// a message is acknowledged on the legacy side only after the broker confirms
// and routes its unchanged copy, and nothing is ever discarded.

export const LEGACY_QUEUES = Object.freeze({
  primary: 'service.messages',
  retry: 'service.messages.retry',
  dead: 'service.messages.dead',
});

const PROPERTIES = ['contentType', 'contentEncoding', 'headers', 'deliveryMode', 'priority', 'correlationId',
  'replyTo', 'expiration', 'messageId', 'timestamp', 'type', 'userId', 'appId'];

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

/** Pending legacy outbox rows publish to service.events once the new service starts; refuse while a topic has no subscriber. */
export async function checkLegacyOutbox({ pool, managementUrl, vhost = '/' }) {
  const get = managementRequest(managementUrl);
  const { rows } = await pool.query(
    "SELECT topic, count(*)::int AS count FROM outbox_messages WHERE state = 'pending' GROUP BY topic ORDER BY topic");
  const bindings = (await get(`/api/exchanges/${encodeURIComponent(vhost)}/service.events/bindings/source`)) ?? [];
  const keys = bindings.filter((binding) => binding.destination_type === 'queue').map((binding) => binding.routing_key);
  const unbound = rows.filter((row) => !keys.some((key) => topicMatches(key, row.topic))).map((row) => row.topic);
  if (unbound.length > 0)
    throw new Error(`pending outbox topics have no subscriber binding on service.events: ${unbound.join(', ')}`);
  return { pending: rows.reduce((sum, row) => sum + row.count, 0), topics: rows.map((row) => row.topic) };
}

/** Moves legacy primary and retry messages to the service's new primary queue and dead letters to its new dead-letter queue, then retires the legacy queues. */
export async function migrateLegacyQueues({ connection, target }) {
  const probe = async (queue) => {
    const channel = await connection.createChannel();
    channel.on('error', () => {});
    try { return await channel.checkQueue(queue); } catch { return undefined; } finally { await channel.close().catch(() => {}); }
  };
  const legacy = {};
  for (const [name, queue] of Object.entries(LEGACY_QUEUES)) {
    legacy[name] = await probe(queue);
    if (legacy[name]?.consumerCount > 0) throw new Error(`${queue} still has consumers; stop the legacy service first`);
  }
  for (const queue of [target.primary, target.dead])
    if (!(await probe(queue))) throw new Error(`${queue} does not exist; start the new service's topology first`);

  const channel = await connection.createConfirmChannel();
  let channelError;
  channel.on('error', (error) => { channelError = error; });
  const moved = [];
  const move = async (from, to, requireIdentity) => {
    let count = 0;
    for (let message; (message = await channel.get(from, { noAck: false })); count++) {
      const { messageId, type } = message.properties;
      if (requireIdentity && (!messageId || !type)) {
        channel.nack(message, false, true);
        throw new Error(`${from} holds a message without an ID or type; resolve it by hand`);
      }
      const properties = Object.fromEntries(PROPERTIES.filter((key) => message.properties[key] !== undefined)
        .map((key) => [key, message.properties[key]]));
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
    throw channelError ?? error;
  } finally {
    await channel.close().catch(() => {});
  }
}

async function publishConfirmed(channel, queue, content, properties) {
  let returned = false;
  const onReturn = (message) => { if (message.fields.routingKey === queue && message.properties.messageId === properties.messageId) returned = true; };
  channel.on('return', onReturn);
  try {
    await new Promise((resolve, reject) => channel.sendToQueue(queue, content, { ...properties, persistent: true, mandatory: true },
      (error) => (error ? reject(error) : resolve())));
    await new Promise((resolve) => setImmediate(resolve));
    if (returned) throw new Error(`RabbitMQ returned a message for ${queue}`);
  } finally {
    channel.removeListener('return', onReturn);
  }
}
