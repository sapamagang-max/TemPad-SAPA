use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};

use futures_core::future::BoxFuture;
use futures_core::stream::BoxStream;
use futures_core::Stream;
use tokio_stream::StreamExt;
use sqlx::{
    error::BoxDynError,
    postgres::{PgArguments, PgPool, PgQueryResult, PgRow, PgStatement, PgTypeInfo},
    Arguments, Describe, Either, Error, Execute, Executor, Postgres, Transaction,
};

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

/// Pool wrapper yang aman 100% di Supabase PgBouncer Transaction Pooler (port 6543):
/// - Query tanpa parameter memakai Simple Query (`args = None`), 1 RTT & tanpa prepared statement.
/// - Query berparameter dijalankan di dalam 1 transaksi `BEGIN..COMMIT` agar PgBouncer tidak pernah
///   menukar koneksi server Postgres di antara `Parse(UNNAMED)` dan `Bind(UNNAMED)`.
#[derive(Clone, Debug)]
pub struct DbPool(pub PgPool);

impl DbPool {
    pub fn new(pool: PgPool) -> Self {
        Self(pool)
    }

    pub async fn begin(&self) -> Result<Transaction<'_, Postgres>, Error> {
        self.0.begin().await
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

        match args_res {
            Ok(None) => (&self.0).fetch_many(ExtractedQuery { sql, args: None }),
            Ok(Some(args)) => {
                let pool = self.0.clone();
                let fut: Pin<Box<dyn Future<Output = Result<Vec<Either<PgQueryResult, PgRow>>, Error>> + Send + 'e>> =
                    Box::pin(async move {
                        let mut tx = pool.begin().await?;
                        // WAJIB pakai `fetch_many` (bukan `fetch_all`) agar `Either::Left(PgQueryResult)`
                        // termasuk `rows_affected()` dari UPDATE/INSERT/DELETE tidak pernah terbuang!
                        let mut stream = (&mut *tx).fetch_many(ExtractedQuery {
                            sql,
                            args: Some(args),
                        });
                        let mut collected = Vec::new();
                        while let Some(step) = stream.next().await {
                            match step {
                                Ok(item) => collected.push(item),
                                Err(err) => {
                                    drop(stream);
                                    let _ = tx.rollback().await;
                                    return Err(err);
                                }
                            }
                        }
                        drop(stream);
                        tx.commit().await?;
                        Ok(collected)
                    });
                Box::pin(FutureVecStream {
                    fut: Some(fut),
                    items: Vec::new().into_iter(),
                    ready: false,
                })
            }
            Err(err) => {
                let fut: Pin<Box<dyn Future<Output = Result<Vec<Either<PgQueryResult, PgRow>>, Error>> + Send + 'e>> =
                    Box::pin(async move { Err(err) });
                Box::pin(FutureVecStream {
                    fut: Some(fut),
                    items: Vec::new().into_iter(),
                    ready: false,
                })
            }
        }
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

        match args_res {
            Ok(None) => (&self.0).fetch_optional(ExtractedQuery { sql, args: None }),
            Ok(Some(args)) => Box::pin(async move {
                let mut tx = self.0.begin().await?;
                let res = (&mut *tx)
                    .fetch_optional(ExtractedQuery {
                        sql,
                        args: Some(args),
                    })
                    .await;
                match res {
                    Ok(opt) => {
                        tx.commit().await?;
                        Ok(opt)
                    }
                    Err(err) => {
                        let _ = tx.rollback().await;
                        Err(err)
                    }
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
