import type { OutboxAggregateType, OutboxEventEnvelope, OutboxEventType } from '@yimsta/contracts';

export class OutOfOrderEventError extends Error {
  constructor(
    public readonly aggregateType: string,
    public readonly aggregateId: string,
    public readonly expectedVersion: number,
    public readonly actualVersion: number,
  ) {
    super(
      `Out-of-order outbox event for ${aggregateType}:${aggregateId}: expected v${expectedVersion}, got v${actualVersion}`,
    );
    this.name = 'OutOfOrderEventError';
  }
}

export class DeadLetterConsistencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeadLetterConsistencyError';
  }
}

export interface StoredOutboxEvent<TPayload = Record<string, unknown>>
  extends OutboxEventEnvelope<TPayload> {
  sequenceNo: number;
  status: 'pending' | 'published' | 'dead_letter';
  retryCount: number;
  nextAttemptAt: Date;
  publishedAt: Date | null;
  lastError: string | null;
  createdAt: Date;
}

export interface DeadLetterRecord {
  id: number;
  eventId: string;
  consumerName: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  reason: string;
  consistencyVerified: boolean;
  verifierNotes: string;
  payload: Record<string, unknown>;
  deadLetteredAt: Date;
}

export interface ConsistencyVerificationResult {
  verified: boolean;
  notes: string;
}

export type ConsistencyVerifier = (
  event: StoredOutboxEvent,
) => Promise<ConsistencyVerificationResult> | ConsistencyVerificationResult;

export interface OutboxTransactionContext {
  getLastProcessedVersion(
    consumerName: string,
    aggregateType: string,
    aggregateId: string,
  ): Promise<number>;
  hasProcessedEvent(consumerName: string, eventId: string): Promise<boolean>;
  recordProcessedEvent(
    consumerName: string,
    event: OutboxEventEnvelope,
  ): Promise<boolean>;
  updateConsumerCheckpoint(
    consumerName: string,
    aggregateType: string,
    aggregateId: string,
    version: number,
  ): Promise<void>;
}

export interface OutboxStorePort {
  appendOutboxEvent(
    event: OutboxEventEnvelope,
    tx?: unknown,
  ): Promise<StoredOutboxEvent>;
  fetchDispatchableAggregateHeads(limit?: number): Promise<StoredOutboxEvent[]>;
  runAtomicConsume<T>(
    consumerName: string,
    event: StoredOutboxEvent,
    businessHandler: (txCtx: OutboxTransactionContext, tx: unknown) => Promise<T>,
  ): Promise<{ status: 'applied' | 'duplicate'; result?: T }>;
  markPublished(eventId: string): Promise<void>;
  scheduleRetry(eventId: string, errorMessage: string, backoffMs: number): Promise<void>;
  deadLetterWithAudit(params: {
    eventId: string;
    consumerName: string;
    reason: string;
    verifier: ConsistencyVerifier;
  }): Promise<DeadLetterRecord>;
  listDeadLetters(): Promise<DeadLetterRecord[]>;
  listOutboxEvents(): Promise<StoredOutboxEvent[]>;
}

export class OutboxDispatcher {
  constructor(
    private readonly store: OutboxStorePort,
    private readonly consumerName: string,
    private readonly maxRetries = 8,
    private readonly publishTransport?: (event: StoredOutboxEvent) => Promise<void>,
  ) {}

  async dispatchBatch(
    handler: (
      event: StoredOutboxEvent,
      tx: unknown,
    ) => Promise<void>,
    verifier?: ConsistencyVerifier,
    limit = 25,
  ): Promise<{ published: number; duplicates: number; retried: number; deadLettered: number }> {
    const heads = await this.store.fetchDispatchableAggregateHeads(limit);
    let published = 0;
    let duplicates = 0;
    let retried = 0;
    let deadLettered = 0;

    for (const event of heads) {
      try {
        const outcome = await this.store.runAtomicConsume(
          this.consumerName,
          event,
          async (_txCtx, tx) => {
            await handler(event, tx);
          },
        );

        await this.store.markPublished(event.eventId);
        if (this.publishTransport) {
          await this.publishTransport(event);
        }

        if (outcome.status === 'duplicate') {
          duplicates++;
        } else {
          published++;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const nextRetry = event.retryCount + 1;
        if (nextRetry >= this.maxRetries && verifier) {
          await this.store.deadLetterWithAudit({
            eventId: event.eventId,
            consumerName: this.consumerName,
            reason: message,
            verifier,
          });
          deadLettered++;
        } else {
          const backoffMs = Math.min(30_000, 250 * 2 ** Math.min(6, event.retryCount));
          await this.store.scheduleRetry(event.eventId, message, backoffMs);
          retried++;
        }
      }
    }

    return { published, duplicates, retried, deadLettered };
  }
}

export function createOutboxEnvelope<TPayload extends Record<string, unknown>>(params: {
  eventId: string;
  eventType: OutboxEventType;
  aggregateType: OutboxAggregateType;
  aggregateId: string;
  aggregateVersion: number;
  traceId: string;
  payload: TPayload;
}): OutboxEventEnvelope<TPayload> {
  return {
    eventId: params.eventId,
    eventType: params.eventType,
    aggregateType: params.aggregateType,
    aggregateId: params.aggregateId,
    aggregateVersion: params.aggregateVersion,
    occurredAt: new Date().toISOString(),
    traceId: params.traceId,
    payload: params.payload,
  };
}
