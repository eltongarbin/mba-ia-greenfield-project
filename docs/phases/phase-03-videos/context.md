---
phase: phase-03-videos
status: in_progress
---

# Phase 03 — Context

## Scope

Deliver the video upload and asynchronous processing foundation: create a private draft before upload; transfer directly from the browser to private S3-compatible storage under the delegated 10,000,000,000-byte cap; process the source in a separate worker with FFprobe/FFmpeg; persist safe metadata and a thumbnail; and expose a stable, unique playback/download URL. Phase 03 performs upload and processing and authorizes playback only for ready+public videos, but does not publish videos or change visibility. Phase 04 owns visibility/publication, including public/unlisted policy; Phase 05 owns unlisted direct-link playback behavior. Implementation is authorized and in progress. The user delegated selection of conservative operational defaults and S3 package versions; values recorded in the linked planning documents are agent-selected under that delegation, not literal user-confirmed values. Provider/client and runtime gates remain open. See [technical decisions](../../decisions/technical-decisions-phase-03-videos.md) and [progress](progress.md).

## Existing project conventions to preserve

- NestJS feature modules own their entities and repository registration. Keep controllers thin and domain rules in services.
- TypeORM schema changes use reversible migrations; production schema synchronization stays disabled.
- Authentication is global by default; public playback is an explicit opt-out. `@CurrentUser()` supplies the JWT subject and email.
- Management authorization follows the existing User↔Channel ownership relationship and the JWT subject.
- Preserve the established `{ statusCode, error, message }` error envelope and global validation/exception-filter behavior.
- Compose-to-Compose connections use service DNS names, never `localhost` or `127.0.0.1`. Browser-facing object-storage URLs must be separately reachable/configured where needed.
- API server must not be started unless explicitly requested. All npm/npx/node/tsc/test commands run inside Docker. Integration and E2E suites sharing the DB run serially with `--runInBand`.
- Do not add out-of-scope cleanup or cosmetic changes. Record the existing channel-creation retry/transaction concern separately; do not fix it in this phase.

## Technical shape

The browser uploads signed multipart parts to private storage; NestJS owns session authorization and completion verification. Validate declared size before initiating upload, derive the expected part count/sizes, constrain valid part numbers and verify uploaded part sizes as well as final object size. The transfer-cap enforcement mechanism must be tested with the selected provider; post-completion checks alone are insufficient. An owner-authorized recovery operation may use paginated storage `ListParts` to recover part numbers and opaque ETags without exposing storage upload IDs. An accepted PostgreSQL-backed job record commits atomically with the `processing` transition. A separate worker claims leased jobs, downloads the source through internal storage networking, runs bounded FFprobe/FFmpeg commands, persists thumbnail/metadata, then sets `ready`. Public access resolves only for ready, public videos; Phase 03 has no publication or visibility-changing operation. Stable app URLs freshly authorize each resolution then redirect: `GET` resolves to signed `GET` and preserves a single `Range`; `HEAD` resolves to signed `HEAD`, preserves the method, returns metadata without a body, ignores `Range`, and has no range-response guarantee. Preserve final storage `206`/`416` media responses and range headers; application-generated pre-redirect errors use the standard JSON envelope. A visibility change blocks new resolutions, but already-issued signed reads may remain usable until their TTL expires. No transcoding is in scope for v1 under the accepted decision.

## Dependencies and assumptions

- Existing backend stack: NestJS 11, TypeScript 5.7, TypeORM 0.3.28, PostgreSQL 17, Jest 30, Supertest 7. `package.json` declares `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` at `^3.1196.0`; `package-lock.json` resolves both to `3.1196.0`. The container typecheck and mocked pagination tests passed against the installed SDK types; live provider behavior remains unverified. No queue/broker dependency is proposed; durable processing jobs use PostgreSQL.
- AWS SDK for JavaScript v3 S3 client + presigner are used as the S3-compatible API boundary. The manifest/lockfile resolve `3.1196.0`; container typecheck and mocked pagination tests passed against those SDK types. Context7 was unavailable during planning; official references are linked in `library-refs.md` as a fallback. Live behavior and compatibility with the configured provider remain unverified.
- The PostgreSQL-backed processing-job table is selected; no new queue/broker package is proposed. Do not reopen broker selection without an explicit decision/scope change.
- The MP4/H.264/AAC profile and exclusion of transcoding in v1 are accepted. Worker code invokes FFprobe/FFmpeg to validate/extract media metadata and generate thumbnails. The worker image was built and executed with FFmpeg/FFprobe 5.1.9. Binary/image pinning and provenance, patch process, resource limits, deployment runtime behavior, and licensing remain verification gates.
- Delegated defaults selected for planning are: 10,000,000,000-byte decimal SI cap, 64 MiB part size, 15-minute part-URL TTL, 24-hour upload-session expiry, four concurrent browser uploads, and five total transient-processing attempts with exponential backoff from one second, capped at five minutes, with jitter. These are agent-selected under delegation, not literal user-confirmed values. Provider-enforceable per-part and whole-transfer size limits, SDK API compatibility, and runtime behavior still require verification. Recovery API limits and cancellation details, retention of draft/failed assets, permanent-deletion semantics, broader retention automation beyond the approved published-video/thumbnail no-expiration boundary, signed-read TTL/revocation, and deployment endpoint/CORS settings remain open. Incomplete multipart uploads are to be aborted on cancellation/expiry with storage lifecycle cleanup as a backstop; this is distinct from unresolved source and thumbnail retention. The stable-URL redirect with method-specific GET/HEAD and single-Range GET behavior is accepted as a contract, but storage/provider and browser/client behavior remains unverified.

## Cross-phase boundary

Phase 03 creates private drafts and implements upload/processing plus playback authorization for ready+public media; it does not publish videos, change visibility, or expose a visibility-changing `PATCH`. Phase 04 owns editing/visibility and draft-to-publication policy, including public/unlisted choices. Phase 05 owns unlisted direct-link playback behavior. Phase 03 must not expose draft/private media through playback, metadata, storage keys, or signed URLs. Upload and processing are separate from API serving: no media bytes are proxied through NestJS on upload. Media-byte delivery also bypasses NestJS under the accepted redirect contract; storage/provider and browser/client behavior remains unverified.
