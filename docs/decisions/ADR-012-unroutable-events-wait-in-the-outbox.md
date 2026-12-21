# ADR-012: An unroutable event waits in the outbox; the service keeps running

- **Status:** Accepted
- **Date:** 2026-12-20
- **Issue:** [#41](https://github.com/fvw-development-center/typescript-service-template/issues/41)

## Context

The outbox dispatcher publishes with mandatory routing, so RabbitMQ returns an event that no queue is bound to. Until now that threw a plain `Error`, the outbox worker stopped, the service exited, and `src/main.ts` printed only `Service failed: Error`. It prints only the error's name on purpose: error messages from the database or broker clients can carry connection details, and `test/log-secrets.test.mjs` checks that no credential reaches the logs.

Found while verifying the first-feature guide (#39): a new event type published before any subscriber existed stopped the service, and nothing said which event or why. The row stayed in the outbox, and the event was sent only after a queue was bound and the service was started again.

## Options

1. **Keep stopping, with a clear message.** An orchestrator restarts the service in a loop until a queue is bound. HTTP and consuming stop meanwhile, for a problem in another service's deployment.
2. **Keep running and retry the event with a growing delay.** HTTP and consuming go on; the event is sent soon after a queue is bound, without a restart. Each worker reads the outbox oldest first, so a waiting event usually holds back the events after it, as under option 1. That is not an ordering guarantee: with several replicas, another worker can skip the row while it is locked and send a later one, as `SKIP LOCKED` already allowed.
3. **Skip the unroutable event and send the later ones.** Needs a retry schedule per row (a migration) and gives up per-producer order for a deployment mistake.

## Decision

Option 2.

- `publishConfirmed` throws `UnroutableMessage`, which records the exchange, routing key and message ID and says in its message that no queue is bound to that routing key on that exchange.
- The outbox worker (`src/adapters/outbound/outbox-worker.ts`) leaves the row unsent, logs the event ID and that message, adds 1 to the `outbox.publish.unroutable` counter (attribute `messaging.rabbitmq.routing_key`), and retries after 1 s, doubling up to 30 s. The delay is kept per worker, so replicas retry independently. A sent event, or an empty outbox, resets the delay. Any other failure still stops the service, as before.
- Readiness is unchanged: the service can still serve and consume, so it stays ready.
- An unroutable republish by the consumer, to the service's own retry or dead-letter queue, still stops the service, since it means the service's own topology is broken. `src/startup.ts` now passes that `UnroutableMessage` on instead of replacing it with `RabbitMQ consumer failed`, as it still does for other consumer errors. The consumer also closes the channel, so closing it again at shutdown fails; `runService` now keeps the failure that stopped it as the one it throws, and logs only that shutdown also failed. A failed close after a clean stop is still thrown. Dead-letter redrive (`--redrive-dead-letters`) throws it unchanged.
- `src/main.ts` prints the message of an `UnroutableMessage` in full, and still only the name of any other error. Its message holds only an exchange name and a routing key (an event type, or one of the service's own queue names), which are not secret.

## Consequences

- A producer deployed before its subscribers keeps running and catches up by itself, but the events after the waiting one are usually held back too. The log line and the counter say which routing key needs a binding; alert on the counter rather than wait for a crash loop.
- The contract is unchanged: a row is marked sent only after RabbitMQ confirms and routes it.
- `test/service-journey.test.mjs` publishes an event before its queue is bound, waits for the warning, checks that the service stays ready and the row stays unsent, then binds the queue and receives the event. It then deletes the dead-letter queue, has the handler fail a message on its last retry, and checks that the service stops with the `UnroutableMessage` naming that queue.
