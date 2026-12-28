---
id: technical-decisions-phase-03-videos
title: Technical decisions — Phase 03: Videos
status: accepted
related_phases:
  - phase-03-videos
---

# Technical decisions — Phase 03: Videos

**Decision state:** accepted for Phase 03 implementation based on the approved implementation plan. Previously accepted design choices remain approved at the level documented: the private draft-first lifecycle and owner-authorization boundary, the PostgreSQL-backed queue, the MP4/H.264/AAC profile with no transcoding in v1, and the stable-URL redirect contract. The user delegated selection of conservative operational defaults and exact S3 SDK package versions; those selections are recorded below and in `library-refs.md` as agent-selected under delegated authority, not as literal user-confirmed values. The retry policy is selected below. The approved retention boundary is limited to published videos and thumbnails having no automatic expiration; it does not settle draft/failed-asset retention, permanent deletion, or broader retention automation. These selections do not replace provider, client, licensing, or runtime verification. The AWS SDK `3.1196.0` packages typecheck and mocked pagination tests pass; live provider behavior remains unverified.

## TD-03.1 — Direct multipart upload to private S3-compatible storage

**Status:** accepted
**Recommendation:** The browser uploads video parts directly to a private S3-compatible bucket using short-lived presigned `UploadPart` URLs. NestJS creates and owns the multipart upload, authorizes each operation, issues URLs, verifies the completed object with storage-side metadata, and queues processing. Video bytes must never pass through the API.

**Alternatives considered:** API-proxied uploads; a provider-specific resumable-upload protocol; public object upload URLs.

**Trade-offs:** Direct upload avoids API bandwidth and memory pressure and supports retrying individual parts. It requires a browser-reachable object-storage endpoint, correct CORS (including exposing `ETag`), constrained signing, and careful handling of incomplete uploads. Keep buckets private; never let a client choose an object key or multipart upload ID.

**Delegated operational defaults (selected, not literal user-confirmations):** decimal SI cap 10,000,000,000 bytes; 64 MiB part size; 15-minute part-URL TTL; 24-hour upload-session expiry; and four parallel browser uploads. Before initiating multipart upload, validate the declared size as positive and within the selected cap, then calculate `partCount = ceil(declaredSize / partSize)`. Accept only part numbers `1..partCount`; expected non-final parts have exactly `partSize` bytes and the final part has the remaining bytes. Bind each signed part request to its expected size where the selected provider supports enforceable content-length signing, and verify all uploaded part sizes before completion. Provider-enforceable per-part and whole-transfer cap enforcement remains an implementation and runtime-verification gate: a post-completion `HeadObject` check alone does not enforce the transfer cap. Completion requires one ordered, unique manifest entry for every expected part, with opaque ETags; verify the completed object size equals the declared size with `HeadObject` before queueing.

**Recovery and failure semantics:** Persist the upload session and object key before returning upload instructions. An owner-authorized recovery operation may call storage `ListParts` to reconstruct uploaded part numbers, sizes, and opaque ETags after browser state loss; handle every pagination marker server-side and never expose the storage upload ID. Treat ETags as opaque completion tokens, not content checksums. Completion must be idempotent. If storage completes but the DB transition fails, the session stays recoverable and a retry/reconciler checks the completed object before creating exactly one processing job. Abort incomplete multipart uploads on cancellation/expiry; configure storage lifecycle cleanup as a second line of defense.

**Implementation references selected under delegation:** `@aws-sdk/client-s3@3.1196.0` and `@aws-sdk/s3-request-presigner@3.1196.0`, matching the current manifest range `^3.1196.0` and lockfile resolution. This implementation resolution supersedes the earlier delegated planning selection of `3.1195.0`. Container typechecking and mocked pagination tests pass against the installed SDK types. Context7 was unavailable; linked official documentation was consulted. These checks do not establish live provider behavior. See [library references](../phases/phase-03-videos/library-refs.md).

**Evidence:** AWS documents 10,000 parts, a 5 MiB minimum for non-final parts, and a 5 GiB maximum part size; this leaves ample multipart capacity for the selected application cap. The 10 GB cap is an application rule, not an S3 limit. MinIO documents S3 multipart compatibility and its own implementation thresholds. Browser CORS, transfer-time cap enforcement, and external-vs-internal endpoints must be verified against the chosen MinIO deployment.

## TD-03.2 — PostgreSQL-backed durable processing jobs for v1

**Status:** accepted
**Recommendation:** Use a persisted `video_processing_jobs` table in PostgreSQL, written in the same DB transaction that moves a verified upload into `processing`. A separately runnable worker claims eligible jobs with short transactions and `FOR UPDATE SKIP LOCKED`, using a lease, bounded retries, exponential backoff, and a terminal failure state. The worker loads the source object key from the database; jobs carry identifiers, not file bytes or user-controlled paths.

**Alternatives considered:** RabbitMQ; BullMQ with Redis; AWS SQS; PostgreSQL transactional outbox plus one of those brokers.

**Trade-offs:** PostgreSQL avoids adding and operating a broker before throughput and availability requirements are known, and makes processing intent atomic with the video state. It adds polling and database load and is not a general-purpose broker. The job table must use indexed bounded polling, leases, stale-job recovery, deduplication, and backoff. If throughput or independent queue operations later require a broker, introduce it behind a queue port and use a transactional outbox; do not dual-write the database and broker.

**Failure semantics and selected retry defaults:** At-least-once execution is assumed. Job claiming, completion, and processing outputs must be idempotent; a worker crash must allow a lease to expire and the job to be reclaimed. A unique processing-generation key prevents duplicate jobs. Retry only transient storage/process failures for at most five total attempts (including the initial attempt), with exponential backoff starting at one second, capped at five minutes, and jitter. Do not retry malformed or unsupported media; classify it as a safe terminal failure. Never mark `ready` until metadata and thumbnail objects are durable.

## TD-03.3 — Dedicated FFprobe/FFmpeg worker; no transcoding in v1

**Status:** accepted
**Recommendation:** Run FFprobe and FFmpeg as pinned system binaries in a separate worker container, not in the HTTP request process. Download each source to a per-job temporary directory using the worker's internal storage endpoint, invoke binaries with fixed argument arrays (no shell), enforce time/CPU/memory/disk limits, and upload a generated thumbnail plus extracted metadata before marking ready. Do not transcode unless the scope is explicitly expanded.

**Accepted media profile:** No transcoding is included in v1; accept only the playback-compatible MP4 container, H.264/AVC video, and AAC audio profile, validated from probed media rather than filename or client MIME type. FFmpeg build provenance, patch cadence, and licensing remain open for approval and verification.

**Alternatives considered:** Run media tools in NestJS; add a wrapper library; transcode to a normalized format.

**Trade-offs:** A dedicated process boundary reduces API resource contention and limits blast radius from parser/resource-exhaustion risks. The team must build, patch, pin, and monitor a worker image and choose an FFmpeg distribution/build with compatible licensing. No wrapper dependency is recommended; use the CLI interface behind a small worker-owned adapter.

**Failure semantics:** Use fixed safe input/output paths, no remote URL inputs, restricted worker network egress, and explicit subprocess timeouts. Remove temporary files in a `finally` path and on worker startup reap only the worker's own stale temp directories. Never return internal paths or raw stderr to clients. Persist a bounded, sanitized failure code/message for owners and logs.

## TD-03.4 — Stable application URL with redirect to private object storage

**Status:** accepted
**Recommendation:** Assign an opaque immutable public ID when the draft is created. The canonical playback URL is an application route, not a storage URL. On each stable-URL resolution, the API freshly authorizes only `ready` + `public` videos, then redirects to a short-lived signed storage request. Phase 03 does not publish videos or change visibility; Phase 04 owns publication/visibility and Phase 05 owns unlisted-link playback. A visibility change blocks future stable-URL resolutions, but cannot revoke signed read URLs already issued; those may remain usable until their unresolved TTL expires. Choose and approve the read-URL TTL and any revocation mechanism separately.

**Method and Range contract:** For `GET`, resolve to a signed storage `GET` and preserve the client's single `Range` header through the redirect flow. The final storage response should provide `206 Partial Content`, `Content-Range`, and `Content-Length`; an unsatisfiable range should preserve `416` and `Content-Range: bytes */<size>`. For `HEAD`, resolve to a signed storage `HEAD`, preserve the method, return metadata without a body, and ignore `Range`; no range-response guarantee applies to `HEAD`. Verify redirect status/method handling, header forwarding, and these semantics through actual browsers/clients, MinIO, and production-compatible storage. The redirect response itself is not `206`; if product acceptance requires the canonical URL's first response to be `206`, use a CDN or streaming delivery layer instead and re-estimate bandwidth/cost. A final storage `416` is a media response, not an API-generated error: preserve its HTTP status and `Content-Range` rather than wrapping it in JSON. Errors generated by the application before redirect continue to use the established JSON error envelope.

**Local runtime observation (2026-12-23):** In the disposable Compose/PostgreSQL/MinIO setup, a ready fixture temporarily marked public returned GET 200 (32,552 bytes) and HEAD 200 with `Content-Length: 32552`, `Content-Type: video/mp4`, `Accept-Ranges: bytes`, and no body after following the API's 307 redirect. `Range: bytes=0-99` returned 206 with `Content-Range: bytes 0-99/32552` and 100 bytes. An unsatisfiable range returned 416, but the final MinIO response omitted the expected `Content-Range: bytes */32552`. A separate direct signed GET to a disposable instance of the pinned image (`minio/minio:RELEASE.2025-09-07T16-13-09Z-cpuv1`, commit `07c3a429bfed433e49018cb0f78a52145d4bedeb`) against a 32,552-byte object with `Range: bytes=999999-` also returned 416 without `Content-Range` (the response included `Accept-Ranges`, `Content-Length: 517`, `Content-Type: application/xml`, and `Server: MinIO`). This confirms the omission is present in the direct response from this local MinIO version and is not introduced solely by the API redirect. No exact upstream issue or internal root cause was established. Visibility was restored to private after the redirected check. RFC 9110 §15.5.17 says a server generating 416 SHOULD, rather than MUST, generate `Content-Range`; the project's accepted contract nevertheless expects this header, so the local result remains a contract failure. A separate focused in-process E2E against disposable live MinIO verifies the API-generated unsatisfiable-range response for both playback and download: `416`, `Content-Range: bytes */<verified size>`, no `Location`, and an empty body; this API path does not request a signed read URL. Thus the tested API-generated 416 contract passes, while the direct MinIO 416 response still omits the header. This is partial local evidence only: final-storage behavior, target-provider/browser/client compatibility, and the full live download redirect flow remain open.

**Download:** Provide a separate stable download route that redirects to the same private object with a sanitized `Content-Disposition: attachment` filename. Apply the same `GET`/`HEAD` method handling and authorization boundaries. Do not reveal bucket names, object keys, or signed URLs in ordinary video API responses.

**Alternatives considered:** Public permanent object URLs; API streaming proxy; CDN signed cookies/URLs.

**Trade-offs:** A redirect keeps large playback traffic off NestJS and preserves provider range serving, but redirects and browser header forwarding must be validated. A proxy gives tighter first-hop control but consumes API bandwidth and connections. A CDN is a future option requiring additional infrastructure and cache/auth policy.

## TD-03.5 — Draft-private lifecycle and owner authorization

**Status:** accepted
**Recommendation:** Create a draft before any transfer, assign a random public ID, and default visibility to `private`. Use explicit states `draft → uploading → processing → ready`, with `failed` as a terminal processing result and a separately tracked upload-session lifecycle. Keep the data model compatible with Phase 04's visibility/publication flow, but do not expose a Phase 03 operation that publishes a video or changes visibility. Phase 04 owns visibility and publication, including public/unlisted policy; Phase 05 owns unlisted direct-link playback behavior. Do not implement unlisted semantics here.

Management routes require authentication and must prove ownership through the existing User↔Channel relationship and JWT subject. For video IDs or upload-session IDs not owned by the caller, return the established non-disclosing `404` convention (the unauthorized owner-lookup E2E assertion remains unverified). Anonymous playback and download are permitted only for ready, public videos; drafts, private videos, and failed videos return non-disclosing `404`. The public state is established by the later Phase 04 publication flow, not by a Phase 03 endpoint.

**Alternatives considered:** Create the video record only after a successful upload instead of creating a private draft first; use a single video state to represent both upload-session and processing progress; return `403` for an existing resource the caller does not own; or authorize management with a separate per-video ACL rather than the current User↔Channel ownership relationship.

**Trade-offs:** Draft-first gives the owner a durable resource to which upload sessions, retries, and processing jobs can be attached, but adds explicit lifecycle transitions and cleanup cases. Keeping upload-session state separate from video-processing state makes failures and recovery more specific, at the cost of coordinating two state machines. A non-disclosing `404` avoids confirming another user's resource exists, while `403` is more explicit but leaks existence. Reusing User↔Channel ownership avoids a new ACL system and matches existing project authorization, but requires ownership checks to follow that relationship.

**Retention boundary:** Published videos and thumbnails are approved to have no automatic expiration. This does not define retention for drafts or failed assets, permanent-deletion semantics, or broader retention automation; those remain open.

## Open approval and verification gates

The following items remain unresolved; accepted decisions above are not reopened by these gates:

1. Implement and verify provider-enforceable per-part and whole-transfer cap limits for the selected upload policy (10,000,000,000 bytes total, 64 MiB parts, four parallel browser uploads, 15-minute part-URL TTL, 24-hour session expiry). The values are selected under delegation; enforcement is not runtime-verified, and checking only the completed object is insufficient. Resume/cancel API details and limits remain open.
2. A valid MP4/H.264/AAC fixture (3 seconds, 640×360) was processed successfully by the local worker and served by MinIO; this is limited evidence for the selected profile, not a full compatibility claim. Verify invalid-media behavior and target-runtime compatibility; approve FFmpeg image/build provenance, patch cadence, and licensing.
3. Local MinIO validation followed the API 307 redirect and observed GET/HEAD 200, HEAD without a body, valid single-Range 206 with `Content-Range`, and an unsatisfiable-range 416 without the expected header from MinIO. A direct signed GET to the pinned local MinIO image independently reproduced that omission, so it is present in this version's direct storage response, not introduced solely by the redirect; no exact upstream issue or internal root cause was established. A focused live-MinIO E2E subsequently verified that the API itself returns `416` with `Content-Range: bytes */<verified size>`, no `Location`, and an empty body for valid unsatisfiable single-byte ranges on both playback and download, without requesting a signed read URL. The tested API-generated path passes; provider-level final-storage behavior, target-provider/browser/client compatibility, and the full live download redirect flow remain open.
4. Resolve visibility/publication policy in Phase 04 and unlisted-link behavior in Phase 05. Source-video retention, permanent deletion, thumbnail retention, and broader retention automation remain undecided; these are distinct from the selected 24-hour upload-session expiry, incomplete-multipart cleanup, and transient-job retry defaults. Owner-facing failed-job behavior also remains open.
5. Approve playback signed-read URL TTL and whether a revocation mechanism is required; previously issued URLs may remain valid until expiry unless the provider offers and the system uses revocation.
6. The implementation and new HTTP E2E cases use non-disclosing `404` for unauthorized owner lookups; the E2E assertion remains unexecuted and needs confirmation in the focused suite.
7. Configure and verify the browser-reachable MinIO/S3 endpoint, CORS origins/methods/headers, and production object-storage/CDN settings.
8. The owner-authorized `ListParts` recovery flow and pagination are implemented in source; exercise pagination, ownership, and recovery against the selected provider. Storage upload IDs must remain server-side.
9. The manifest and lockfile align on SDK `3.1196.0` (`^3.1196.0` manifest range), superseding the earlier delegated `3.1195.0` selection. Container typechecking and mocked pagination tests pass against the installed types; Context7 was unavailable and linked official documentation was consulted. Live provider behavior remains unverified; do not claim it is verified from compile-time checks or generic references alone.

## References

- AWS S3 multipart upload limits: https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html
- AWS S3 `GetObject` and byte ranges: https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html
- AWS S3 `ListParts` (multipart recovery and pagination): https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListParts.html
- AWS S3 incomplete multipart cleanup: https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpu-abort-incomplete-mpu-lifecycle-config.html
- AWS SDK for JavaScript v3 S3 examples: https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/javascript_s3_code_examples.html
- MinIO AIStor S3 API compatibility: https://docs.min.io/aistor/developers/s3-api-compatibility/
- MinIO AIStor server thresholds: https://docs.min.io/aistor/reference/aistor-server/thresholds/
- RabbitMQ acknowledgements and publisher confirms: https://www.rabbitmq.com/docs/confirms
- BullMQ idempotent jobs: https://docs.bullmq.io/patterns/idempotent-jobs
- Amazon SQS Standard delivery: https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/standard-queues.html
- PostgreSQL `SKIP LOCKED`: https://www.postgresql.org/docs/current/sql-select.html
- FFprobe: https://ffmpeg.org/ffprobe.html
- FFmpeg filters: https://ffmpeg.org/ffmpeg-filters.html
- HTTP semantics, including Range, 206 and 416: https://www.rfc-editor.org/rfc/rfc9110.html
