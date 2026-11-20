import type { OutboxEventEnvelope } from '@yimsta/contracts';
import { DbHandle, acquirePgAdvisoryXactLock } from './pg-client.js';
import {
  ConsistencyVerifier,
  DeadLetterConsistencyError,
  DeadLetterRecord,
  OutOfOrderEventError,
  OutboxStorePort,
  OutboxTransactionContext,
  StoredOutboxEvent,
} from './outbox.js';

export class PgOutboxStore implements OutboxStorePort {
  constructor(private readonly dbHandle: DbHandle) {}

  async appendOutboxEvent(
    event: OutboxEventEnvelope,
    client?: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  ): Promise<StoredOutboxEvent> {
    const target = client ?? this.dbHandle.pool;
    const res = (await target.query(
      `INSERT INTO outbox_events
        (event_id, event_type, aggregate_type, aggregate_id, aggregate_version, trace_id, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        event.eventId,
        event.eventType,
        event.aggregateType,
        event.aggregateId,
        event.aggregateVersion,
        event.traceId,
        JSON.stringify(event.payload),
      ],
    )) as { rows: any[] };
    return this.mapRow(res.rows[0]);
  }

  async fetchDispatchableAggregateHeads(limit = 25): Promise<StoredOutboxEvent[]> {
    // Distinct per-aggregate lowest pending version ready for attempt
    const res = await this.dbHandle.pool.query(
      `SELECT DISTINCT ON (aggregate_type, aggregate_id) *
       FROM outbox_events
       WHERE status = 'pending' AND next_attempt_at <= NOW()
       ORDER BY aggregate_type, aggregate_id, aggregate_version ASC
       LIMIT $1`,
      [limit],
    );
    return res.rows.map((r) => this.mapRow(r));
  }

  async runAtomicConsume<T>(
    consumerName: string,
    event: StoredOutboxEvent,
    businessHandler: (txCtx: OutboxTransactionContext, tx: unknown) => Promise<T>,
  ): Promise<{ status: 'applied' | 'duplicate'; result?: T }> {
    return this.dbHandle.withTransaction(async (_tx, client) => {
      await acquirePgAdvisoryXactLock(
        client,
        `outbox:${consumerName}:${event.aggregateType}:${event.aggregateId}`,
      );

      const seenRes = await client.query(
        'SELECT 1 FROM processed_events WHERE consumer_name = $1 AND event_id = $2 LIMIT 1',
        [consumerName, event.eventId],
      );
      if (seenRes.rowCount && seenRes.rowCount > 0) {
        return { status: 'duplicate' };
      }

      const cpRes = await client.query(
        `SELECT last_processed_version FROM consumer_checkpoints
         WHERE consumer_name = $1 AND aggregate_type = $2 AND aggregate_id = $3
         FOR UPDATE`,
        [consumerName, event.aggregateType, event.aggregateId],
      );
      const lastProcessed = cpRes.rows[0]?.last_processed_version ?? 0;

      if (event.aggregateVersion <= lastProcessed) {
        await client.query(
          `INSERT INTO processed_events
            (consumer_name, event_id, aggregate_type, aggregate_id, aggregate_version)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
          [
            consumerName,
            event.eventId,
            event.aggregateType,
            event.aggregateId,
            event.aggregateVersion,
          ],
        );
        return { status: 'duplicate' };
      }

      if (event.aggregateVersion !== lastProcessed + 1) {
        throw new OutOfOrderEventError(
          event.aggregateType,
          event.aggregateId,
          lastProcessed + 1,
          event.aggregateVersion,
        );
      }

      const txCtx: OutboxTransactionContext = {
        getLastProcessedVersion: async () => lastProcessed,
        hasProcessedEvent: async () => false,
        recordProcessedEvent: async (c, e) => {
          const r = await client.query(
            `INSERT INTO processed_events
              (consumer_name, event_id, aggregate_type, aggregate_id, aggregate_version)
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
            [c, e.eventId, e.aggregateType, e.aggregateId, e.aggregateVersion],
          );
          return (r.rowCount ?? 0) > 0;
        },
        updateConsumerCheckpoint: async (c, at, ai, ver) => {
          await client.query(
            `INSERT INTO consumer_checkpoints
              (consumer_name, aggregate_type, aggregate_id, last_processed_version, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (consumer_name, aggregate_type, aggregate_id)
             DO UPDATE SET last_processed_version = EXCLUDED.last_processed_version, updated_at = NOW()`,
            [c, at, ai, ver],
          );
        },
      };

      const result = await businessHandler(txCtx, client);
      await txCtx.recordProcessedEvent(consumerName, event);
      await txCtx.updateConsumerCheckpoint(
        consumerName,
        event.aggregateType,
        event.aggregateId,
        event.aggregateVersion,
      );
      return { status: 'applied', result };
    });
  }

  async markPublished(eventId: string): Promise<void> {
    await this.dbHandle.pool.query(
      `UPDATE outbox_events SET status = 'published', published_at = NOW(), last_error = NULL WHERE event_id = $1`,
      [eventId],
    );
  }

  async scheduleRetry(eventId: string, errorMessage: string, backoffMs: number): Promise<void> {
    await this.dbHandle.pool.query(
      `UPDATE outbox_events
       SET retry_count = retry_count + 1,
           last_error = $2,
           next_attempt_at = NOW() + ($3 * INTERVAL '1 millisecond')
       WHERE event_id = $1`,
      [eventId, errorMessage, backoffMs],
    );
  }

  async deadLetterWithAudit(params: {
    eventId: string;
    consumerName: string;
    reason: string;
    verifier: ConsistencyVerifier;
  }): Promise<DeadLetterRecord> {
    const res = await this.dbHandle.pool.query(
      'SELECT * FROM outbox_events WHERE event_id = $1 LIMIT 1',
      [params.eventId],
    );
    if (!res.rows[0]) {
      throw new Error(`Outbox event ${params.eventId} not found`);
    }
    const event = this.mapRow(res.rows[0]);
    const verification = await params.verifier(event);
    if (!verification.verified) {
      throw new DeadLetterConsistencyError(
        `Cannot dead-letter event ${params.eventId} without consistency verification: ${verification.notes}`,
      );
    }

    return this.dbHandle.withTransaction(async (_tx, client) => {
      await client.query(
        `UPDATE outbox_events SET status = 'dead_letter', last_error = $2 WHERE event_id = $1`,
        [params.eventId, params.reason],
      );
      const inserted = await client.query(
        `INSERT INTO dead_letter_events
          (event_id, consumer_name, aggregate_type, aggregate_id, aggregate_version, reason, consistency_verified, verifier_notes, payload)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7, $8)
         RETURNING *`,
        [
          event.eventId,
          params.consumerName,
          event.aggregateType,
          event.aggregateId,
          event.aggregateVersion,
          params.reason,
          verification.notes,
          JSON.stringify(event.payload),
        ],
      );
      const row = inserted.rows[0];
      return {
        id: row.id,
        eventId: row.event_id,
        consumerName: row.consumer_name,
        aggregateType: row.aggregate_type,
        aggregateId: row.aggregate_id,
        aggregateVersion: row.aggregate_version,
        reason: row.reason,
        consistencyVerified: row.consistency_verified,
        verifierNotes: row.verifier_notes,
        payload: row.payload,
        deadLetteredAt: new Date(row.dead_lettered_at),
      };
    });
  }

  async listDeadLetters(): Promise<DeadLetterRecord[]> {
    const res = await this.dbHandle.pool.query('SELECT * FROM dead_letter_events ORDER BY id DESC');
    return res.rows.map((row) => ({
      id: row.id,
      eventId: row.event_id,
      consumerName: row.consumer_name,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      aggregateVersion: row.aggregate_version,
      reason: row.reason,
      consistencyVerified: row.consistency_verified,
      verifierNotes: row.verifier_notes,
      payload: row.payload,
      deadLetteredAt: new Date(row.dead_lettered_at),
    }));
  }

  async listOutboxEvents(): Promise<StoredOutboxEvent[]> {
    const res = await this.dbHandle.pool.query(
      'SELECT * FROM outbox_events ORDER BY sequence_no ASC',
    );
    return res.rows.map((r) => this.mapRow(r));
  }

  private mapRow(row: any): StoredOutboxEvent {
    return {
      eventId: row.event_id,
      sequenceNo: row.sequence_no,
      eventType: row.event_type,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      aggregateVersion: row.aggregate_version,
      traceId: row.trace_id,
      occurredAt: new Date(row.created_at).toISOString(),
      payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload,
      status: row.status,
      retryCount: row.retry_count,
      nextAttemptAt: new Date(row.next_attempt_at),
      publishedAt: row.published_at ? new Date(row.published_at) : null,
      lastError: row.last_error,
      createdAt: new Date(row.created_at),
    };
  }
}
