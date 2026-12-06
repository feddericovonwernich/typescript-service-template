use std::{env, error::Error, fmt, sync::atomic::{AtomicUsize, Ordering}};
use prost::Message;
use service::{contracts::service::v1::Event, startup::{message_handler::{IncomingMessage, MessageHandler, MessageUnitOfWork}, messaging::{PostgresUnitOfWorkFactory, RabbitMqConsumer}, postgres::{connect, OutboxStore}, rabbitmq::RabbitMqPublisher}};
use sqlx::PgConnection;
use lapin::{options::{BasicAckOptions, BasicGetOptions, BasicPublishOptions}, Connection, ConnectionProperties};

struct Factory;
struct Work<'a>(&'a mut PgConnection);
impl MessageUnitOfWork for Work<'_> {}
impl PostgresUnitOfWorkFactory for Factory {
    type UnitOfWork<'a> = Work<'a>;
    fn bind<'a>(&self, connection: &'a mut PgConnection) -> Work<'a> { Work(connection) }
}
#[derive(Debug)] struct Failed;
impl fmt::Display for Failed { fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { write!(f, "intentional failure") } }
impl Error for Failed {}
struct Handler { calls: AtomicUsize }
impl MessageHandler<Work<'_>> for Handler {
    type Error = Box<dyn Error + Send + Sync>;
    async fn handle(&self, message: &IncomingMessage, work: &mut Work<'_>) -> Result<(), Self::Error> {
        let event = Event::decode(message.payload.as_slice())?;
        assert_eq!(event.event_id, message.message_id);
        assert_eq!(event.topic, message.topic);
        assert_eq!(event.payload, [0, 128, 255]);
        self.calls.fetch_add(1, Ordering::SeqCst);
        if message.message_id == "rust-retry" { return Err(Box::new(Failed)); }
        sqlx::query("INSERT INTO interop_rust_effects (id) VALUES ($1)").bind(&message.message_id).execute(&mut *work.0).await?;
        Ok(())
    }
}
#[tokio::test]
async fn interop() -> Result<(), Box<dyn Error>> {
    let broker = env::var("INTEROP_AMQP")?;
    let management = env::var("INTEROP_MANAGEMENT")?;
    let pool = connect(&env::var("INTEROP_POSTGRES")?).await?;
    let bindings = vec!["interop.to-rust".to_owned()];
    let publisher = RabbitMqPublisher::connect(&broker, &management, "interop-rust", &bindings).await?;
    if env::var("INTEROP_STAGE")? == "setup" {
        sqlx::query("CREATE TABLE interop_rust_effects (id text PRIMARY KEY)").execute(&pool).await?;
        let event = Event { event_id: "rust-event".into(), topic: "interop.to-ts".into(), payload: vec![0, 128, 255] };
        let mut tx = pool.begin().await?;
        OutboxStore::persist(&mut tx, &event.event_id, &event.topic, &event.encode_to_vec()).await?;
        tx.commit().await?;
        let mut tx = pool.begin().await?;
        assert!(OutboxStore::dispatch_next(&mut tx, &publisher).await.map_err(|e| e.to_string())?);
        tx.commit().await?;
        return Ok(());
    }
    let consumer = RabbitMqConsumer::connect(&broker, &management, "interop-rust", &bindings, pool.clone(), Factory).await?;
    let handler = Handler { calls: AtomicUsize::new(0) };
    for _ in 0..4 { assert!(consumer.consume_one(&handler).await?); }
    assert_eq!(handler.calls.load(Ordering::SeqCst), 3);
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM interop_rust_effects").fetch_one(&pool).await?;
    assert_eq!(count, 2);
    let conn = Connection::connect(&broker, ConnectionProperties::default()).await?;
    let channel = conn.create_channel().await?;
    let retry = channel.basic_get("service.interop-rust.messages.retry".into(), BasicGetOptions::default()).await?.expect("Rust produced retry");
    assert_eq!(retry.delivery.properties.message_id().as_ref().unwrap().as_str(), "rust-retry");
    let properties = retry.delivery.properties.clone();
    channel.basic_publish("".into(), "service.interop-ts.messages".into(), BasicPublishOptions { mandatory: true, ..Default::default() }, &retry.delivery.data, properties).await?.await?;
    retry.delivery.ack(BasicAckOptions::default()).await?;
    Ok(())
}
