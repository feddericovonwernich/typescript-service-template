// Runs the current Rust template against migrated state: declares its topology,
// then dispatches the legacy outbox rows and consumes its migrated queue.
use std::{env, error::Error, fmt};

use service::startup::{
    message_handler::{IncomingMessage, MessageHandler, MessageUnitOfWork},
    messaging::{PostgresUnitOfWorkFactory, RabbitMqConsumer},
    postgres::{OutboxStore, connect},
    rabbitmq::RabbitMqPublisher,
};
use sqlx::PgConnection;

struct Factory;
struct Work<'a>(&'a mut PgConnection);
impl MessageUnitOfWork for Work<'_> {}
impl PostgresUnitOfWorkFactory for Factory {
    type UnitOfWork<'a> = Work<'a>;
    fn bind<'a>(&self, connection: &'a mut PgConnection) -> Work<'a> {
        Work(connection)
    }
}

#[derive(Debug)]
struct Unexpected(String);
impl fmt::Display for Unexpected {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl Error for Unexpected {}

struct Recording;
impl MessageHandler<Work<'_>> for Recording {
    type Error = Box<dyn Error + Send + Sync>;
    async fn handle(&self, message: &IncomingMessage, work: &mut Work<'_>) -> Result<(), Self::Error> {
        let mut expected = vec![0, 128, 255];
        expected.extend_from_slice(message.message_id.as_bytes());
        if message.payload != expected {
            return Err(Box::new(Unexpected(format!("payload of {} changed", message.message_id))));
        }
        sqlx::query("INSERT INTO migration_effects (id, topic) VALUES ($1, $2)")
            .bind(&message.message_id)
            .bind(&message.topic)
            .execute(&mut *work.0)
            .await?;
        Ok(())
    }
}

#[tokio::test]
async fn current() -> Result<(), Box<dyn Error>> {
    let broker = env::var("MIGRATION_AMQP")?;
    let management = env::var("MIGRATION_MANAGEMENT")?;
    let bindings = vec!["orders.created".to_owned()];
    let publisher = RabbitMqPublisher::connect(&broker, &management, "orders", &bindings).await?;
    if env::var("MIGRATION_STAGE")? == "declare" {
        publisher.close().await?;
        return Ok(());
    }
    let pool = connect(&env::var("MIGRATION_POSTGRES")?).await?;
    loop {
        let mut tx = pool.begin().await?;
        let dispatched = OutboxStore::dispatch_next(&mut tx, &publisher).await.map_err(|e| e.to_string())?;
        tx.commit().await?;
        if !dispatched {
            break;
        }
    }
    let consumer = RabbitMqConsumer::connect(&broker, &management, "orders", &bindings, pool.clone(), Factory).await?;
    while consumer.consume_one(&Recording).await? {}
    publisher.close().await?;
    Ok(())
}
