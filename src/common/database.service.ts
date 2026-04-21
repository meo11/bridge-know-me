import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

/**
 * Thin wrapper around a pg Pool that enforces RLS by setting
 * `app.current_user_id` at the start of every transaction.
 *
 * Callers should use `withUser(userId, fn)` for any query that
 * touches user data. The session variable is LOCAL to the
 * transaction so concurrent requests cannot leak across users.
 */
@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private pool!: Pool;

  constructor(private readonly config: ConfigService) {}

  onModuleInit(): void {
    this.pool = new Pool({
      connectionString: this.config.getOrThrow<string>('DATABASE_URL'),
      max: 10,
      idleTimeoutMillis: 30_000,
    });
    this.pool.on('error', (err) => {
      this.logger.error('Unexpected idle pg client error', err.stack);
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
  }

  /**
   * Run `fn` inside a transaction scoped to `userId` via RLS.
   * All reads/writes performed on the passed client are filtered
   * to rows where `user_id = :userId`.
   */
  async withUser<T>(userId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // set_config with is_local=true scopes the setting to this transaction
      await client.query('SELECT set_config($1, $2, true)', ['app.current_user_id', userId]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Escape hatch for migrations / health checks — does NOT set
   * the RLS user context, so it bypasses nothing; queries on
   * RLS-enabled tables will return empty sets.
   */
  async queryUnscoped<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<T>> {
    return this.pool.query<T>(text, params as unknown[] | undefined);
  }
}
