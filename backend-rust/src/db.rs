use futures_core::future::BoxFuture;
use futures_core::stream::BoxStream;
use sqlx::{
    database::Database,
    error::BoxDynError,
    postgres::{PgPool, PgQueryResult, PgRow, PgStatement, PgTypeInfo},
    Describe, Either, Error, Execute, Executor, Postgres, Transaction,
};

/// Wrapper `Execute` yang selalu menonaktifkan named prepared statement (`persistent = false`)
/// agar kompatibel 100% dengan Supabase PgBouncer Transaction Pooler (port 6543).
pub struct Unprepared<E>(pub E);

impl<'q, DB: Database, E: Execute<'q, DB>> Execute<'q, DB> for Unprepared<E> {
    #[inline]
    fn sql(&self) -> &'q str {
        self.0.sql()
    }

    #[inline]
    fn statement(&self) -> Option<&DB::Statement<'q>> {
        None
    }

    #[inline]
    fn take_arguments(&mut self) -> Result<Option<DB::Arguments<'q>>, BoxDynError> {
        self.0.take_arguments()
    }

    #[inline]
    fn persistent(&self) -> bool {
        false
    }
}

/// Pool wrapper yang memaksa semua query memakai `StatementId::UNNAMED`
/// sehingga tidak pernah memicu error `prepared statement "sqlx_s_1" already exists`
/// pada Supabase Transaction Pooler.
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
        query: E,
    ) -> BoxStream<'e, Result<Either<PgQueryResult, PgRow>, Error>>
    where
        'c: 'e,
        E: 'q + Execute<'q, Self::Database>,
    {
        (&self.0).fetch_many(Unprepared(query))
    }

    fn fetch_optional<'e, 'q: 'e, E>(
        self,
        query: E,
    ) -> BoxFuture<'e, Result<Option<PgRow>, Error>>
    where
        'c: 'e,
        E: 'q + Execute<'q, Self::Database>,
    {
        (&self.0).fetch_optional(Unprepared(query))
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
    ) -> BoxFuture<'e, Result<Describe<Postgres>, Error>>
    where
        'c: 'e,
    {
        (&self.0).describe(sql)
    }
}
