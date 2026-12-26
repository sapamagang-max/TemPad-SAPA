use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use futures_core::future::BoxFuture;
use futures_core::stream::BoxStream;
use futures_core::Stream;
use sqlx::{
    error::BoxDynError,
    pool::PoolConnection,
    postgres::{PgArguments, PgPool, PgQueryResult, PgRow, PgStatement, PgTypeInfo},
    Arguments, Connection, Describe, Either, Error, Execute, Executor, Postgres, Transaction,
};
use tokio_stream::StreamExt;

/// Batas waktu keras per query di dalam DbPool agar socket TCP half-open (NAT/Supavisor)
/// tidak pernah menahan koneksi pool selamanya meskipun pemanggil lupa memasang timeout.
const DB_QUERY_TIMEOUT: Duration = Duration::from_secs(25);

/// RAII guard untuk `PoolConnection<Postgres>` yang 100% bebas connection-leak di sqlx 0.8:
/// - Di `sqlx-core 0.8`, `PoolConnection::drop()` memanggil `return_to_pool()` -> `raw.ping().await`
///   TANPA timeout! Jika socket TCP sedang half-open saat future dibatalkan (`tokio::time::timeout`
///   atau client HTTP memutus koneksi), task background `return_to_pool()` menggantung SELAMANYA
///   dan membocorkan permit pool hingga seluruh pool mati total (`pool timed out`).
/// - Guard ini memastikan jika query gagal, timeout, atau dibatalkan sebelum `return_clean()`
///   dipanggil, koneksi langsung di-`detach()` (melepas permit pool dalam 0ms) lalu di-`close_hard()`
///   dengan batas waktu ketat 2 detik.
struct CancelSafeConn(Option<PoolConnection<Postgres>>);

impl CancelSafeConn {
    fn new(conn: PoolConnection<Postgres>) -> Self {
        Self(Some(conn))
    }

    fn conn_mut(&mut self) -> &mut PoolConnection<Postgres> {
        self.0.as_mut().expect("CancelSafeConn already taken")
    }

    /// Kembalikan koneksi sehat secara normal ke pool (tetap dijaga oleh `after_release` 3s timeout).
    fn return_clean(mut self) {
        if let Some(conn) = self.0.take() {
            drop(conn);
        }
    }
}

impl Drop for CancelSafeConn {
    fn drop(&mut self) {
        if let Some(conn) = self.0.take() {
            let raw = conn.detach();
            tokio::spawn(async move {
                let _ = tokio::time::timeout(Duration::from_secs(2), raw.close_hard()).await;
            });
        }
    }
}

struct ExtractedQuery<'q> {
    sql: &'q str,
    args: Option<PgArguments>,
}

impl<'q> Execute<'q, Postgres> for ExtractedQuery<'q> {
    #[inline]
    fn sql(&self) -> &'q str {
        self.sql
    }

    #[inline]
    fn statement(&self) -> Option<&PgStatement<'q>> {
        None
    }

    #[inline]
    fn take_arguments(&mut self) -> Result<Option<PgArguments>, BoxDynError> {
        Ok(self.args.take())
    }

    #[inline]
    fn persistent(&self) -> bool {
        false
    }
}

struct FutureVecStream<'e, T> {
    fut: Option<Pin<Box<dyn Future<Output = Result<Vec<T>, Error>> + Send + 'e>>>,
    items: std::vec::IntoIter<T>,
    ready: bool,
}

impl<'e, T: Unpin> Stream for FutureVecStream<'e, T> {
    type Item = Result<T, Error>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        if !this.ready {
            if let Some(fut) = this.fut.as_mut() {
                match fut.as_mut().poll(cx) {
                    Poll::Pending => return Poll::Pending,
                    Poll::Ready(Ok(vec)) => {
                        this.fut = None;
                        this.items = vec.into_iter();
                        this.ready = true;
                    }
                    Poll::Ready(Err(err)) => {
                        this.fut = None;
                        this.ready = true;
                        return Poll::Ready(Some(Err(err)));
                    }
                }
            }
        }
        Poll::Ready(this.items.next().map(Ok))
    }
}

fn query_timeout_error() -> Error {
    Error::Io(std::io::Error::new(
        std::io::ErrorKind::TimedOut,
        "Database query timed out (half-open/slow connection reset)",
    ))
}

/// Pool wrapper yang aman 100% di Supabase PgBouncer/Supavisor Transaction Pooler (port 6543):
/// - Query tanpa parameter memakai Simple Query (`args = None`), 1 RTT & tanpa prepared statement.
/// - Query berparameter dijalankan di dalam 1 transaksi `BEGIN..COMMIT` pada koneksi tunggal
///   agar Supavisor tidak pernah menukar backend Postgres antara `Parse(UNNAMED)` dan `Bind(UNNAMED)`.
/// - Seluruh query dilindungi `CancelSafeConn` + batas waktu keras agar koneksi half-open
///   tidak pernah membocorkan permit pool.
#[derive(Clone, Debug)]
pub struct DbPool(pub PgPool);

impl DbPool {
    pub fn new(pool: PgPool) -> Self {
        Self(pool)
    }

    pub async fn begin(&self) -> Result<Transaction<'_, Postgres>, Error> {
        self.0.begin().await
    }

    /// Statistik live koneksi pool: (total_size, idle_count)
    pub fn pool_metrics(&self) -> (u32, usize) {
        (self.0.size(), self.0.num_idle())
    }
}

impl<'c> Executor<'c> for &'c DbPool {
    type Database = Postgres;

    fn fetch_many<'e, 'q: 'e, E>(
        self,
        mut query: E,
    ) -> BoxStream<'e, Result<Either<PgQueryResult, PgRow>, Error>>
    where
        'c: 'e,
        E: 'q + Execute<'q, Self::Database>,
    {
        let sql = query.sql();
        let args_res = match query.take_arguments() {
            Ok(Some(args)) if args.len() > 0 => Ok(Some(args)),
            Ok(_) => Ok(None),
            Err(e) => Err(Error::Encode(e)),
        };

        let pool = self.0.clone();
        let fut: Pin<
            Box<dyn Future<Output = Result<Vec<Either<PgQueryResult, PgRow>>, Error>> + Send + 'e>,
        > = match args_res {
            Ok(None) => Box::pin(async move {
                let mut guard = CancelSafeConn::new(pool.acquire().await?);
                let run = async {
                    let mut stream = (&mut **guard.conn_mut()).fetch_many(ExtractedQuery {
                        sql,
                        args: None,
                    });
                    let mut collected = Vec::new();
                    while let Some(step) = stream.next().await {
                        collected.push(step?);
                    }
                    Ok::<_, Error>(collected)
                };
                match tokio::time::timeout(DB_QUERY_TIMEOUT, run).await {
                    Ok(Ok(collected)) => {
                        guard.return_clean();
                        Ok(collected)
                    }
                    Ok(Err(err)) => Err(err),
                    Err(_) => Err(query_timeout_error()),
                }
            }),
            Ok(Some(args)) => Box::pin(async move {
                let mut guard = CancelSafeConn::new(pool.acquire().await?);
                let run = async {
                    (&mut **guard.conn_mut()).execute("BEGIN").await?;
                    // WAJIB pakai `fetch_many` (bukan `fetch_all`) agar `Either::Left(PgQueryResult)`
                    // termasuk `rows_affected()` dari UPDATE/INSERT/DELETE tidak pernah terbuang!
                    let mut stream = (&mut **guard.conn_mut()).fetch_many(ExtractedQuery {
                        sql,
                        args: Some(args),
                    });
                    let mut collected = Vec::new();
                    while let Some(step) = stream.next().await {
                        match step {
                            Ok(item) => collected.push(item),
                            Err(err) => {
                                drop(stream);
                                let _ = tokio::time::timeout(
                                    Duration::from_secs(2),
                                    (&mut **guard.conn_mut()).execute("ROLLBACK"),
                                )
                                .await;
                                return Err(err);
                            }
                        }
                    }
                    drop(stream);
                    (&mut **guard.conn_mut()).execute("COMMIT").await?;
                    Ok::<_, Error>(collected)
                };
                match tokio::time::timeout(DB_QUERY_TIMEOUT, run).await {
                    Ok(Ok(collected)) => {
                        guard.return_clean();
                        Ok(collected)
                    }
                    Ok(Err(err)) => Err(err),
                    Err(_) => Err(query_timeout_error()),
                }
            }),
            Err(err) => Box::pin(async move { Err(err) }),
        };

        Box::pin(FutureVecStream {
            fut: Some(fut),
            items: Vec::new().into_iter(),
            ready: false,
        })
    }

    fn fetch_optional<'e, 'q: 'e, E>(
        self,
        mut query: E,
    ) -> BoxFuture<'e, Result<Option<PgRow>, Error>>
    where
        'c: 'e,
        E: 'q + Execute<'q, Self::Database>,
    {
        let sql = query.sql();
        let args_res = match query.take_arguments() {
            Ok(Some(args)) if args.len() > 0 => Ok(Some(args)),
            Ok(_) => Ok(None),
            Err(e) => Err(Error::Encode(e)),
        };

        let pool = self.0.clone();
        match args_res {
            Ok(None) => Box::pin(async move {
                let mut guard = CancelSafeConn::new(pool.acquire().await?);
                let run = (&mut **guard.conn_mut()).fetch_optional(ExtractedQuery {
                    sql,
                    args: None,
                });
                match tokio::time::timeout(DB_QUERY_TIMEOUT, run).await {
                    Ok(Ok(opt)) => {
                        guard.return_clean();
                        Ok(opt)
                    }
                    Ok(Err(err)) => Err(err),
                    Err(_) => Err(query_timeout_error()),
                }
            }),
            Ok(Some(args)) => Box::pin(async move {
                let mut guard = CancelSafeConn::new(pool.acquire().await?);
                let run = async {
                    (&mut **guard.conn_mut()).execute("BEGIN").await?;
                    let res = (&mut **guard.conn_mut())
                        .fetch_optional(ExtractedQuery {
                            sql,
                            args: Some(args),
                        })
                        .await;
                    match res {
                        Ok(opt) => {
                            (&mut **guard.conn_mut()).execute("COMMIT").await?;
                            Ok(opt)
                        }
                        Err(err) => {
                            let _ = tokio::time::timeout(
                                Duration::from_secs(2),
                                (&mut **guard.conn_mut()).execute("ROLLBACK"),
                            )
                            .await;
                            Err(err)
                        }
                    }
                };
                match tokio::time::timeout(DB_QUERY_TIMEOUT, run).await {
                    Ok(Ok(opt)) => {
                        guard.return_clean();
                        Ok(opt)
                    }
                    Ok(Err(err)) => Err(err),
                    Err(_) => Err(query_timeout_error()),
                }
            }),
            Err(err) => Box::pin(async move { Err(err) }),
        }
    }

    fn prepare_with<'e, 'q: 'e>(
        self,
        sql: &'q str,
        parameters: &'e [PgTypeInfo],
    ) -> BoxFuture<'e, Result<PgStatement<'q>, Error>>
    where
        'c: 'e,
    {
        (&self.0).prepare_with(sql, parameters)
    }

    fn describe<'e, 'q: 'e>(
        self,
        sql: &'q str,
    ) -> BoxFuture<'e, Result<Describe<Self::Database>, Error>>
    where
        'c: 'e,
    {
        (&self.0).describe(sql)
    }
}
