# Yimsta Architecture V1.0 — Architecture Decision Records

## ADR-001: Transactional Outbox with Ordered Delivery & Atomic Consumer Idempotency
- Workers commit domain records (`songs`, `download_jobs`, `audio_replacement_jobs`) alongside `outbox_events` in the same PostgreSQL transaction (`aggregate_type`, `aggregate_id`, `aggregate_version`).
- Multiple dispatchers claim eligible aggregates sequentially using `FOR UPDATE SKIP LOCKED` and enforce per-aggregate ordering via `aggregate_checkpoints`.
- Dead-lettered events require explicit audited resolution rather than silent discard.
- API consumers record processed `event_id` in `processed_outbox_events` inside the same transaction as business mutations (`queue_items` promotion, session auto-play).

## ADR-002: Fail-Closed Room Coordination & Redis Fencing
- Redis uses AOF (`--appendonly yes --save 60 1`) and provides monotonic room `fenceToken`s.
- Independent process-local mutexes are never treated as distributed coordination.
- During Redis unavailability, room mutations fall back to PostgreSQL transactional advisory locks (`pg_advisory_xact_lock`) + persistent `sessions.fence_token`; if neither backend is healthy, coordination fails closed (`503 SERVICE_UNAVAILABLE`).

## ADR-003: Separate Signing Keys & Role-Scoped Authority
- Host/admin JWT (`JWT_SECRET`) and ephemeral guest tokens (`GUEST_JWT_SECRET`) use distinct secrets enforced in production.
- `guestJwt` claims bind `sessionId` and `controllerId`. Cross-room usage, deleting another user's queue item, or invoking playback controls returns `403`.
- TV Stage (`role === 'stage'`) is the sole audio clock authority; Host Remote, Display, and Guest views render without competing `<audio>` tags.

## ADR-004: Atomic Staged Media Replacement & Reconciliation
- Media files are downloaded/separated into staging directories, verified with SHA-256 digests (`activeAssetVersion`), and swapped via atomic versioned pointer updates before legacy cleanup.
- Startup reconciliation audits staged vs active pointers idempotently.

## ADR-005: Legacy Compatibility Without Legacy Baggage
- Preserves `@vitejs/plugin-legacy` + `fixSafari12LegacyDetector` + CSS flattening for Smart TVs and iOS 12 WebKit.
- Retires `downloader_concurrency` completely from API contracts, persistence, and UI in favor of server-managed BullMQ worker concurrency.
