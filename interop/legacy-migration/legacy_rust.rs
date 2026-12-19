// Produces populated legacy state with the Rust template's last legacy revision
// (rust-service-template 6d0a315): fixed service.messages queues and its outbox.
use std::{env, error::Error, fmt, time::Duration};

use lapin::{
    BasicProperties, Connection, ConnectionProperties,
    options::{BasicPublishOptions, ConfirmSelectOptions},
};
use service::startup::{
    message_handler::{IncomingMessage, MessageHandler, MessageUnitOfWork},
    messaging::{PostgresUnitOfWorkFactory, RabbitMqConsumer},
    postgres::{OutboxStore, connect},
    rabbitmq::{PRIMARY_QUEUE, RabbitMqPublisher},
};
use sqlx::{PgConnection, PgPool};

struct Factory;
struct Work;
impl MessageUnitOfWork for Work {}
impl PostgresUnitOfWorkFactory for Factory {
    type UnitOfWork<'a> = Work;
    fn bind<'a>(&self, _connection: &'a mut PgConnection) -> Work {
        Work
    }
}

#[derive(Debug)]
struct Failed;
impl fmt::Display for Failed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("intentional legacy failure")
    }
}
impl Error for Failed {}

/// Fails everything, so the legacy consumer retries and then dead-letters.
struct Failing;
impl MessageHandler<Work> for Failing {
    type Error = Failed;
    async fn handle(&self, _message: &IncomingMessage, _work: &mut Work) -> Result<(), Failed> {
        Err(Failed)
    }
}

fn payload(id: &str) -> Vec<u8> {
    let mut bytes = vec![0, 128, 255];
    bytes.extend_from_slice(id.as_bytes());
    bytes
}

async fn persist(pool: &PgPool, id: &str, topic: &str) -> Result<(), Box<dyn Error>> {
    let mut tx = pool.begin().await?;
    OutboxStore::persist(&mut tx, id, topic, &payload(id)).await?;
    tx.commit().await?;
    Ok(())
}

async fn dispatch(pool: &PgPool, publisher: &RabbitMqPublisher) -> Result<(), Box<dyn Error>> {
    let mut tx = pool.begin().await?;
    assert!(OutboxStore::dispatch_next(&mut tx, publisher).await.map_err(|e| e.to_string())?);
    tx.commit().await?;
    Ok(())
}

#[tokio::test]
async fn legacy_state() -> Result<(), Box<dyn Error>> {
    let broker = env::var("MIGRATION_AMQP")?;
    let pool = connect(&env::var("MIGRATION_POSTGRES")?).await?;
    let publisher = RabbitMqPublisher::connect(&broker).await?;
    let consumer = RabbitMqConsumer::connect(&broker, pool.clone(), Factory).await?;

    // A message without an ID, which the legacy consumer dead-letters unchanged.
    let raw = Connection::connect(&broker, ConnectionProperties::default()).await?;
    let channel = raw.create_channel().await?;
    channel.confirm_select(ConfirmSelectOptions::default()).await?;
    let confirm = channel
        .basic_publish(
            "".into(),
            PRIMARY_QUEUE.into(),
            BasicPublishOptions::default(),
            b"no-id",
            BasicProperties::default().with_delivery_mode(2).with_type("orders.created".into()),
        )
        .await?
        .await?;
    assert!(confirm.is_ack());
    raw.close(200, "done".into()).await?;

    // "dead" fails until the legacy consumer gives up after three retries.
    persist(&pool, "dead", "orders.paid").await?;
    dispatch(&pool, &publisher).await?;
    while publisher.dead_letter_count().await? < 2 {
        if !consumer.consume_one(&Failing).await? {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    // "retried" fails once and waits in the legacy retry queue.
    persist(&pool, "retried", "orders.created").await?;
    dispatch(&pool, &publisher).await?;
    assert!(consumer.consume_one(&Failing).await?);

    // Dispatched but not yet consumed.
    for (id, topic) in [("queued-1", "orders.created"), ("queued-2", "orders.paid")] {
        persist(&pool, id, topic).await?;
        dispatch(&pool, &publisher).await?;
    }

    // Still pending in the outbox when the legacy service stops.
    for (id, topic) in [("pending-1", "orders.created"), ("pending-2", "orders.paid"), ("pending-3", "orders.refunded")] {
        persist(&pool, id, topic).await?;
    }
    publisher.close().await?;
    Ok(())
}
