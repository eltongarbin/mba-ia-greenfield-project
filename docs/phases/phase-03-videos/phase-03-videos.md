---
phase: phase-03-videos
title: Phase 03 — Video upload and processing
status: in_progress
---

# Phase 03 — Video upload and processing

**Plan status:** implementation is authorized and in progress; acceptance criteria remain unchanged. A source inventory found implementation for persistence, multipart flows, the worker and media processing, stable playback/download redirects, and reconciliation. Test and local-runtime evidence is recorded in [progress](progress.md); it does not establish target-provider or browser/client compatibility. Previously accepted design choices remain approved at the level documented in [technical decisions](../../decisions/technical-decisions-phase-03-videos.md). The user delegated conservative operational-default and exact S3 SDK version selection; those recorded values are agent-selected under delegation, not literal user-confirmed values. SDK typechecking and mocked pagination tests passed; provider/client, licensing, and deployment-runtime verification gates remain open.

## Goal and scope

Provide an authenticated video-owner flow that creates a private draft, uploads a source file directly to S3-compatible storage with multipart/resume support under the delegated 10,000,000,000-byte cap, processes it asynchronously in a separate worker, extracts metadata and a thumbnail, and exposes a stable unique playback URL. Provider-enforceable per-part and whole-transfer size limits remain unverified and must be validated before implementation is considered complete. Phase 03 authorizes playback/download only for videos that are `ready` and `public`; it does not publish videos or change visibility. Phase 04 owns visibility/publication, including public/unlisted policy, and Phase 05 owns unlisted direct-link playback behavior. For `GET`, the proposed redirect flow preserves a single `Range` request and the final storage response supports `206`/`416`; `HEAD` resolves to signed `HEAD`, returns metadata without a body, ignores `Range`, and has no range-response guarantee. Do not proxy upload bytes through NestJS and do not add transcoding unless separately approved.

### In scope

- Video, upload-session, and processing-job persistence with reversible migrations and constraints.
- Owner-scoped draft creation, upload-session, status, recovery, cancel, and retry-safe completion APIs; no visibility-changing or publication API in Phase 03.
- S3-compatible private storage, browser-to-storage presigned multipart transfer, owner-authorized upload recovery, storage-side verification, and incomplete-upload cleanup.
- Separately runnable worker with FFprobe metadata extraction and FFmpeg thumbnail output.
- Stable playback/download routes for ready+public videos, method-specific `GET`/`HEAD` handling, single-range behavior for `GET`, safe download filename, and error mapping.
- Unit, PostgreSQL integration, MinIO integration, worker integration, and HTTP E2E tests.

### Out of scope unless approved

- Changing video visibility, publishing drafts, and public/unlisted policy (Phase 04); unlisted direct-link playback behavior (Phase 05).
- Video transcoding, adaptive bitrate packaging, live streaming, captions, moderation, comments, likes, subscriptions, or CDN procurement.
- Draft/failed-asset retention, permanent-deletion semantics, and broader retention automation beyond the approved boundary that published videos and thumbnails have no automatic expiration. Upload cancellation and orphan/incomplete-upload cleanup are in scope.
- Any direct public bucket access or public object ACLs.

## Accepted choices and open gates

The implementation plan is authorized and work is in progress. Previously accepted design choices remain approved as recorded: PostgreSQL-backed leased jobs; the MP4 + H.264/AVC + AAC input profile with no transcoding in v1; the stable application URL redirect contract, including method-specific `GET`/`HEAD` handling and a single `Range` on `GET`; and private drafts by default. The user delegated conservative operational-default and exact S3 SDK version selection; those values are selected under delegation, not literal user-confirmed specifics. The selected upload and transient-retry defaults are specified below and in the technical decisions/library references. The approved retention boundary is limited to published videos and thumbnails having no automatic expiration; retention for draft/failed assets, permanent-deletion semantics, and broader automation remain open. None of these planning choices establishes provider or deployment-runtime verification.

**Delegated upload defaults selected for planning:** decimal SI cap 10,000,000,000 bytes; 64 MiB multipart parts; 15-minute part-URL TTL; 24-hour upload-session expiry; four concurrent browser part uploads. **Selected transient-processing retry policy:** five total attempts including the initial attempt; exponential backoff from one second, capped at five minutes, with jitter; terminal malformed/unsupported-media failures are not retried. These are agent-selected under the user's delegation, not literal user-confirmed specifics. Multipart policy and `ListParts` recovery are implemented in source, but provider-enforceable per-part and whole-transfer limits, actual pagination/recovery, and storage completion semantics still need provider tests; a post-completion size check alone is insufficient. Derive expected part sizes/count from declared size; allow only valid part numbers; require a complete ordered manifest; verify actual part sizes and final object size. Cancellation/expiry flow exists but requires runtime verification. Signed-read URL TTL/revocation, draft/failed-asset retention, permanent-deletion semantics, broader retention automation beyond the approved published-video/thumbnail no-expiration boundary, FFmpeg image/build provenance/licensing, browser-reachable endpoint/CORS, and production storage/CDN settings remain open. The new E2E cases assert the non-disclosing `404` owner-lookup convention but have not run. The 24-hour upload-session expiry and incomplete-upload cleanup are distinct from the approved no-automatic-expiration boundary for published videos and thumbnails, and from unresolved draft/failed-asset retention and permanent-deletion semantics. Provider, browser/client, and production-compatible behavior for the accepted GET/HEAD/Range redirect contract must still be verified. Phase 04 owns visibility/publication policy and Phase 05 owns unlisted-link behavior. If product acceptance requires the canonical URL itself to return `206` rather than redirect, that is a scope change requiring an approved CDN/proxy design.

## Technical Specifications

### Data Model (proposed)

Names and types are logical; primary-key types and naming must follow verified project conventions during implementation.

#### `videos`

- Internal primary key; `public_id` random opaque UUID with a unique index, assigned when the draft is created and immutable thereafter.
- `channel_id` FK to the owning channel; ownership checks resolve the channel through the JWT subject.
- User-facing `title`; optional `description`; `visibility` (`private`/`public`, default `private`) retained for compatibility with Phase 04; `status` (`draft`, `uploading`, `processing`, `ready`, `failed`). No `unlisted` state or visibility-changing API in this phase. Phase 04 owns publication and visibility transitions.
- Server-generated `source_bucket`/`source_key`; original filename as sanitized display metadata only; declared and verified `size_bytes`; normalized verified content type.
- Probed metadata such as duration, width, height, video/audio codec, container, and thumbnail bucket/key. Do not expose internal storage locations.
- Sanitized failure code/message, `ready_at`, and timestamps. Do not persist stack traces or arbitrary stderr as owner-visible text.

#### `video_upload_sessions`

- Internal primary key and FK to `videos`; storage multipart upload ID and server-generated object key; expected byte count and part size; session state (`active`, `completing`, `completed`, `aborted`, `expired`, `failed`); expiration and completion timestamps.
- Persist only the part-manifest fields required to authorize completion/recovery; do not accept arbitrary client part numbers, keys, or upload IDs. Use uniqueness/constraints to prevent multiple active multipart sessions for one video unless resume/restart policy explicitly allows them.

#### `video_processing_jobs` (accepted PostgreSQL queue)

- Internal primary key; FK to video; processing generation/deduplication key; state (`pending`, `running`, `retry_wait`, `succeeded`, `failed`); attempt count and maximum; `available_at`; lease owner/time; sanitized last error code; timestamps.
- Unique generation key prevents duplicate completion requests from creating duplicate jobs. Index eligibility/lease columns for bounded polling. Claim with short transaction and `FOR UPDATE SKIP LOCKED`; never hold a DB transaction while processing media.
- A transactional outbox is not needed for the recommended DB-backed queue. If a broker is approved instead, add an outbox table and a delivery-state model in SI-03.1 before implementing dual-system publication.

#### State invariants

- Draft exists before any upload session. Only the owning user can manage the draft/session.
- `ready` means verified source plus required metadata and thumbnail are durable.
- Phase 03 creates private drafts and does not publish or change visibility. Phase 04 may publish/alter visibility under its approved policy; only ready+public videos are anonymously playable/downloadable in Phase 03. Unlisted direct-link semantics are deferred to Phase 05.
- Completion and processing-job creation are idempotent. Duplicate worker delivery/retry does not duplicate visible videos or outputs.

### API Contracts (proposed)

The route names below reflect the current controller/E2E source inventory where implemented; the listed behavior is the acceptance contract, not a claim of passing tests. Authenticated owner-management endpoints use the existing global guard and JWT subject; playback/download are explicitly public but still check state/visibility. Phase 03 has no metadata/visibility-changing `PATCH` or publication operation. Phase 04 owns publication/visibility transitions, and Phase 05 owns unlisted direct-link behavior. Use established response/error conventions.

| Method and route | Access | Proposed behavior |
|---|---|---|
| `POST /videos` | authenticated owner | Create private `draft`; assign stable opaque public ID; return video ID/status and upload requirements. No media bytes accepted. |
| `POST /videos/:videoId/upload-sessions` | owner | Create or resume a multipart session after validating the declared size as positive and within the proposed cap; calculate `partCount = ceil(declaredSize / partSize)` and return session ID, part size/count, and expiry. Treat client MIME/filename as hints only; validate actual container/codecs with FFprobe after upload completion. |
| `POST /videos/:videoId/upload-sessions/:sessionId/part-urls` | owner | Issue short-lived presigned URLs only for valid expected part numbers (`1..partCount`), with the expected part size bound/enforced where supported. Return only URLs and required headers; never expose storage upload IDs. |
| `GET /videos/:videoId/upload-sessions/current` | owner | Return current session progress and uploaded part numbers/sizes from storage; server owns pagination and does not expose the storage upload ID. Provider recovery behavior remains unverified. ETags are opaque completion tokens, not checksums. |
| `GET /videos/:videoId/upload-sessions/:sessionId` | owner | Return owner-authorized session progress/recovery data, without internal storage identifiers. Provider pagination/recovery behavior remains unverified. |
| `POST /videos/:videoId/upload-sessions/:sessionId/complete` | owner | Require an ordered manifest with exactly one entry for every expected part number and no duplicates; verify uploaded part sizes and opaque ETags against storage, complete the multipart upload, then verify the final object size equals the declared size. Atomically persist processing state/job and return `202 Accepted`. Safe to retry. |
| `DELETE /videos/:videoId/upload-sessions/:sessionId` | owner | Abort active multipart upload; repeat safely. Does not imply permanent video deletion. |
| `GET /videos/:videoId/processing-status` | owner | Return processing status and sanitized failure details. Never return bucket/key, credentials, or storage upload IDs. |
| `GET /videos/:videoId/playback` | anonymous or authenticated | For ready+public only, resolve the stable URL to a redirect for a signed storage `GET`; preserve a single `Range` header through the client redirect flow. Local MinIO returned `206` with the expected header for a satisfiable range. A focused live-MinIO E2E verified the API-generated `416` response for an unsatisfiable single-byte range; direct MinIO `416` still omits `Content-Range`. Target-provider/browser/client compatibility remains unverified. Phase 03 does not publish videos. |
| `HEAD /videos/:videoId/playback` | anonymous or authenticated | For ready+public only, resolve to signed storage `HEAD`; preserve method, return metadata without a body, and ignore `Range`. No range-response guarantee. |
| `GET /videos/:videoId/download` | anonymous or authenticated | Same readiness/visibility rule as playback; resolve to signed storage `GET` with sanitized attachment filename; preserve single `Range` behavior through the client redirect flow. |
| `HEAD /videos/:videoId/download` | anonymous or authenticated | Same authorization and method-specific `HEAD` behavior as playback; return metadata without a body and ignore `Range`. |

`POST /videos` / upload initiation response may include the stable playback URL only as a URL, not as a signed object URL; playback is unavailable until ready and public. Each stable-URL resolution performs a fresh authorization check. A later visibility change blocks new resolutions but does not revoke a previously issued signed read URL before its TTL expires; read-URL TTL and any revocation behavior remain approval gates. The current response schema, progress/recovery behavior, resource IDs, and route versioning still need focused E2E verification against current API conventions before this SI is marked complete.

### Authorization Matrix

| Capability | Anonymous | Authenticated owner | Other authenticated user |
|---|---|---|---|
| Create draft / create session / request part URLs / recover uploaded parts / complete / cancel | deny | allow for owned channel/video/session | deny; recommend non-disclosing `404` |
| Read/manage draft and processing state | deny | allow | deny; recommend `404` |
| Change video metadata/visibility or publish | deny | defer to Phase 04's approved owner flow | deny; recommend `404` |
| Playback or download | allow only when ready+public | same public rule; owners may inspect status separately | same public rule; private content remains `404`; unlisted direct-link semantics are Phase 05 |
| Read object keys, multipart IDs, presigned upload URLs | deny | only narrowly scoped upload URLs for the active session | deny |

Never treat the unguessability of `public_id` as authorization. The storage bucket remains private and only the server can sign reads.

### Error Catalog (proposed)

Preserve `{ statusCode, error, message }`; exact codes should follow existing error taxonomy. Suggested mapping:

| HTTP | Error code | Scenario |
|---:|---|---|
| 400 | `VALIDATION_ERROR` | Invalid DTO, part numbers, malformed completion manifest, unsupported range syntax if rejected at the application route. |
| 401 | existing auth error | Missing/invalid token for owner-management operation. |
| 404 | `VIDEO_NOT_FOUND` / `UPLOAD_SESSION_NOT_FOUND` | Unknown, not-owned, draft/private/failed/non-public playback resource (non-disclosing). |
| 409 | `VIDEO_STATE_CONFLICT` | Operation not valid for lifecycle state or active completion conflict. |
| 410 | `UPLOAD_SESSION_EXPIRED` | Expired session cannot accept new part URLs; user may start a replacement per policy. |
| 413 | `VIDEO_TOO_LARGE` | Declared or verified object exceeds approved byte cap. |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Probed container/codec outside approved v1 profile. |
| 416 | range media response | For a valid unsatisfiable `GET` range, return `416` with `Content-Range: bytes */<verified-size>`, no redirect, and an empty body; preserve the same status and range header if the final storage provider returns `416`. Do not wrap either media response in the JSON error envelope. |
| 422 | `UPLOAD_COMPLETION_INVALID` / `VIDEO_PROCESSING_FAILED` | Storage manifest/object verification fails or media is invalid. Do not include storage internals. |
| 429 | existing rate-limit error | Excessive draft/session/signing requests. |
| 502/503 | `STORAGE_UNAVAILABLE` / `PROCESSING_UNAVAILABLE` | Transient object-storage dependency failure; client may retry idempotently where safe. |
| 500 | existing generic error | Unexpected failure; no stack trace or object key in response. |

Final storage `206` and `416` responses must be preserved as media responses, including status and relevant range headers. The API also handles a valid unsatisfiable single-byte range before signing and returns a media `416` with the verified size in `Content-Range`, no redirect, and no body; it is not wrapped in the API JSON error envelope. Other application-generated errors before redirect continue to use that envelope. If delivery changes to proxy/CDN, define equivalent method-specific headers and representations at that layer.

### Events/Messages

#### Accepted v1 (database-backed job)

No external broker message. The completion transaction inserts or finds one `video_processing_jobs` row with video ID and processing generation while transitioning the video to `processing`. Worker reads durable state and claims a lease. Job data contains identifiers only; worker retrieves object key and approved processing profile from the database. Internal status changes are `processing.started`, `processing.succeeded`, and `processing.failed` records/log events only if existing observability conventions require them.

#### If a broker is approved instead

Add a transactional outbox in the same transaction as the video-state transition. Proposed versioned message fields: `eventId`, `eventType` (`video.processing.requested.v1`), `occurredAt`, `videoId`, `processingGeneration`, and `schemaVersion`. Do not put bytes, signed URLs, credentials, user-controlled file paths, or unbounded metadata in messages. Publisher and worker are at-least-once; deduplicate by event/generation and acknowledge only after durable outcome or safe retry scheduling.

### Dependency Map

```text
SI-03.1 persistence and lifecycle
  └── SI-03.2 storage/multipart foundation
       └── SI-03.3 draft and owner-scoped upload API
            └── SI-03.4 durable processing handoff and worker boundary
                 └── SI-03.5 FFprobe metadata and thumbnail processing
                      └── SI-03.6 stable playback/download and Range contract

SI-03.7 reconciliation/cleanup depends on SI-03.2, SI-03.4, and SI-03.5.
```

If queue choice changes to a broker, SI-03.1 includes outbox schema and SI-03.4 includes publisher/consumer adapters. Container connection settings use Compose service names for internal traffic and a separate public endpoint for browser-signed URLs. The S3 SDK manifest and lockfile align on `3.1196.0`; container typechecking and mocked pagination tests passed against the installed types, while live provider behavior remains unverified. The worker image build and execution with FFmpeg/FFprobe 5.1.9 are recorded; image/binary provenance, pinning, patch process, resource limits, deployment runtime, and licensing remain open verification gates for SI-03.5.

### Implementation SIs

Implementation is authorized and in progress. A source inventory records SI-03.1–SI-03.7 as in progress with implementation present and verification/provider/provenance gates still open; `progress.md` is the source of truth for live status. The SI action lists below remain the acceptance and verification checklist; do not infer completion from source presence. Each SI is cohesive and limited to five technical actions and five test files.

#### SI-03.1 — Persistence and lifecycle

1. Finalize lifecycle, table/column names, key strategy, and unresolved size policy; implement the accepted PostgreSQL-backed job queue (do not reopen broker selection without a scope/decision change).
2. Add reversible migration(s) for videos, upload sessions, and the approved processing-job or outbox model, including FK/unique/index constraints.
3. Register domain-owned repositories and implement transactional, idempotent transitions and owner-channel lookups.
4. Extend test data-source setup/cleanup safely for the new relations.

**Tests:** unit transition/idempotency cases; PostgreSQL integration for migrations, constraints, ownership query, and atomic processing intent. Maximum five test files.

#### SI-03.2 — Object-storage and multipart foundation

1. Reconcile the storage adapter with the declared/resolved AWS SDK `3.1196.0` packages; verify exact-version API usage via Context7 if available (otherwise official-documentation fallback) and make dependencies available inside the API/worker containers. Keep internal endpoints and the browser-facing endpoint distinct.
2. Configure private bucket behavior, CORS, signed multipart initiation/part URLs/completion/abort, URL expiry and least-privilege credentials.
3. Derive part count and expected sizes from the declared size; validate part numbers, exact completion manifest, actual uploaded part sizes, and final object size. Enforce byte limits during upload where supported; never rely only on post-completion checks or trust filename, MIME, ETag-as-digest, or client-selected keys.
4. Define owner-authorized `ListParts` recovery with server-side pagination, session expiry/resume/cancel behavior, and incomplete multipart lifecycle cleanup.

**Tests:** unit signing/policy validation; MinIO integration with small multipart objects; no 10 GB CI fixture (test cap with metadata/mocks). Maximum five test files.

#### SI-03.3 — Draft and upload-session API

1. Implement create-private-draft-before-upload and owner-scoped start/resume/status operations; do not implement publication or visibility changes.
2. Implement bounded part-URL request, `ListParts`-backed recovery, and complete/cancel APIs with DTO validation and idempotency.
3. Verify every uploaded part and the completed object size against declared-size invariants; transactionally persist `processing` plus durable job/outbox intent before returning `202`.
4. Map application-generated domain/storage failures to the established error envelope; preserve final storage media responses and do not expose storage identifiers.

**Tests:** service unit tests for ownership/state/retries; e2e tests for validation, auth, ownership, response shape and retry-safe completion. Maximum five test files.

#### SI-03.4 — Durable handoff and separate worker boundary

1. Implement approved PostgreSQL queue or broker/outbox adapter and worker command/container entrypoint.
2. Claim with bounded concurrency, leases, graceful shutdown, stale-job recovery, and the selected retry policy: at most five total attempts for transient failures, exponential backoff starting at one second and capped at five minutes with jitter; do not retry terminal media-validation failures.
3. Pass identifiers only; load source and profile from DB; no user-controlled shell commands or remote input URLs.
4. Record safe job status and sanitized terminal errors; ensure readiness is gated on durable outputs.

**Tests:** queue/lease/idempotency unit and DB integration tests; module/worker startup wiring test where applicable. Maximum five test files.

#### SI-03.5 — Metadata and thumbnail processing

1. Use FFprobe JSON/selected fields to inspect the approved profile and extract duration/size/codec dimensions.
2. Generate a deterministic thumbnail with fixed FFmpeg arguments; persist thumbnail before video readiness.
3. Bound input/output size, runtime, CPU/memory and temporary storage; isolate filesystem and network access.
4. Reconcile crashes and clean temporary files; store safe failure codes without stderr/path disclosure.

**Tests:** deterministic small media worker integration; unsupported/corrupt media and timeout/retry tests. Maximum five test files.

#### SI-03.6 — Stable URL, playback and download

1. Assign/use opaque immutable `public_id` and construct stable configured-origin URLs.
2. Implement the ready+public gate (without a Phase 03 publish/visibility endpoint) and approved redirect/proxy/CDN semantics: `GET` to signed `GET`, `HEAD` to signed `HEAD`, method preserved.
3. Verify single byte `Range` on `GET` yields final `206` with correct `Content-Range`/length. For a valid unsatisfiable single-byte range, the API may return `416` before redirect with `Content-Range: bytes */<verified-size>`, no `Location`, and an empty body; preserve those headers if final storage itself returns `416`. Ignore `Range` on `HEAD`; reject or document multiple ranges.
4. Add sanitized attachment disposition for download, fresh authorization on each stable-URL resolution, and avoid leaking object keys/signed credentials.

**Tests:** range parser/policy unit tests; E2E plus MinIO integration for public/private/readiness, HEAD, 206, 416, and download headers. Maximum five test files. **Local finding:** GET/HEAD and satisfiable 206 were observed. The direct signed MinIO `416` still omits `Content-Range`, but a focused live-MinIO E2E verifies that API playback and download return the expected API-generated `416`, `Content-Range: bytes */<verified size>`, no `Location`, and an empty body without requesting a signed read URL. This API-generated scenario passes; direct storage behavior, target-provider/browser/client compatibility, and full live download redirect behavior remain open.

#### SI-03.7 — Reconciliation and cleanup

1. Reconcile expired incomplete multipart sessions and abort storage uploads.
2. Recover jobs with expired leases and classify transient vs terminal retries.
3. Detect completed storage objects with missing DB completion/job intent and orphan objects with no live record.
4. Retain published videos and thumbnails without automatic expiration, per the approved boundary. Do not infer policy for draft/failed assets or permanent deletion; any broader retention automation requires separate approval. Log cleanup outcomes without secrets.

**Tests:** integration tests for idempotent cleanup, orphan recovery, lease recovery, and retention guardrails. Maximum five test files.

## Deliverables

- Reviewed/approved ADR and policy gates.
- Reversible schema migrations and tested video/upload/job lifecycle.
- Direct browser-to-private-storage multipart upload and authenticated owner-scoped API.
- Separately deployable and observable FFprobe/FFmpeg worker with bounded processing.
- Stable public playback/download URLs with state/visibility enforcement and verified Range/206/416 behavior.
- Reconciliation and cleanup policy that avoids deleting retained user media without approval.
- Unit, PostgreSQL, MinIO, worker, and E2E coverage; container-run full suite, typecheck, and lint before implementation is declared done.
- Updated setup/operations docs for storage endpoints, CORS, worker image/runtime, migrations, and failure recovery.

## Verification checklist (partially executed; see `progress.md` for evidence)

A direct request to the pinned local MinIO image confirmed that its unsatisfiable-range `416` omits `Content-Range` without the API redirect. The separate API-generated `416` path is verified for playback and download in focused live-MinIO E2E; the direct storage response and target-provider/browser/client behavior remain open.

- Unit: lifecycle, ownership, retries/idempotency, completion manifest validation, range/error mapping.
- PostgreSQL integration: migration up/down, indexes/constraints, owner queries, transactional processing intent, job claiming/lease recovery.
- MinIO integration: multipart start/parts/complete/retry/abort/expiry, object-size verification, redirects/ranges. Local multipart completion, GET/HEAD, and valid-range 206 were observed. The pinned local MinIO direct `416` (also seen on the earlier redirect-forwarding path) omits `Content-Range`; a later focused live-MinIO E2E verified the API-generated `416` for playback and download with `Content-Range`, no redirect, and an empty body. Abort/expiry and target-provider/browser/client validation remain open.
- Worker integration: small deterministic media fixture, metadata, thumbnail, duplicate/retry, malformed media and timeout.
- E2E: draft-before-upload, authorization, processing status, visibility, stable URL, GET/HEAD, final 206/416 and download filename.
- Run relevant tests during each SI; then full test suite, `npx tsc --noEmit`, and non-mutating lint inside Docker. Integration/E2E suites run serially. Do not start NestJS server unless explicitly requested. Earlier passes and failures are recorded in `progress.md`: the API-generated `416` path has focused live-MinIO E2E evidence, while full live download redirect/Content-Disposition and target-client behavior remain unverified. The last completed full check passed on 2026-12-23; the 2026-12-24 rerun was blocked by Docker/containerd I/O failures and unhealthy services. The 203/205 test-count discrepancy is unresolved, so no current clean validation claim is made.
