---
phase: phase-03-videos
status: in_progress
---

# Phase 03 — Library and runtime references

The user delegated selection of conservative operational defaults and exact S3 SDK package versions; these are agent-selected, not literal user-confirmed values. The implementation follows the current `package.json` declarations (`^3.1196.0`) and synchronized `package-lock.json` resolution (`3.1196.0`) for both `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`. This implementation resolution supersedes the earlier delegated planning selection of `3.1195.0`. Container TypeScript checking and mocked pagination tests passed against the installed SDK types; these do not verify live provider behavior. The worker image was built and executed with FFmpeg/FFprobe 5.1.9. Image/binary provenance and pinning, patching, resource limits, deployment behavior, and licensing remain open verification gates.

| Library/runtime | Current repository status | Proposed use | Version/documentation gate |
|---|---|---|---|
| `@aws-sdk/client-s3@^3.1196.0` | Declared in `package.json`; `package-lock.json` resolves it to `3.1196.0`. Container typecheck and mocked pagination tests passed against installed SDK types; live provider behavior remains unverified. | S3-compatible multipart create/list/complete/abort, `ListParts`-based recovery, `HeadObject`, and object operations behind a storage adapter. | Context7 was unavailable. Use official AWS SDK v3 docs as the fallback, then cross-check MinIO compatibility and exercise provider behavior before claiming it works. |
| `@aws-sdk/s3-request-presigner@^3.1196.0` | Declared in `package.json`; `package-lock.json` resolves it to `3.1196.0`. Container typecheck and mocked pagination tests passed against installed SDK types; live provider behavior remains unverified. | Generate scoped, expiring presigned upload-part and read URLs. | Same version/API verification gate as the S3 client; verify signature behavior and transfer-time size enforcement against the selected provider. |
| Node.js runtime | The development image is recorded as Node `25.6.0`; the lockfile records an engine requirement of Node `>=20.0.0` for both resolved SDK packages. | Runtime compatibility context for the declared S3 SDK dependencies and the separate worker. | The recorded Node version satisfies the SDK engine floor; this does not replace API, storage-connectivity, or multipart-enforcement verification. |
| PostgreSQL queue primitives | Existing PostgreSQL 17; PostgreSQL-backed processing-job table, leases, retries, and a separate worker are present in source/configuration; no new queue package proposed. | Durable job claims via short transactions and `FOR UPDATE SKIP LOCKED`; media processing occurs outside the claim transaction. | Code presence is not runtime verification. Confirm lock/lease/recovery behavior against PostgreSQL 17 and the real test DB. |
| FFmpeg / FFprobe CLI | Worker image build and execution were recorded with FFmpeg/FFprobe 5.1.9; exact image digest and binary provenance are not established. | Probe/validate media and generate thumbnails in a separate worker container. | Pin/record binary build and image digest; verify provenance, patch process, enabled codecs/filters, runtime limits, deployment behavior, and license obligations. Context7 is not applicable to CLI binaries; use official FFmpeg docs. |

## Documentation links

- npm package metadata for `@aws-sdk/client-s3`: https://www.npmjs.com/package/@aws-sdk/client-s3
- npm package metadata for `@aws-sdk/s3-request-presigner`: https://www.npmjs.com/package/@aws-sdk/s3-request-presigner
- AWS SDK for JavaScript v3 S3 code examples: https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/javascript_s3_code_examples.html
- AWS S3 `ListParts` API (multipart recovery and pagination): https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListParts.html
- MinIO AIStor S3 API compatibility: https://docs.min.io/aistor/developers/s3-api-compatibility/
- PostgreSQL `SELECT` / `SKIP LOCKED`: https://www.postgresql.org/docs/current/sql-select.html
- FFprobe: https://ffmpeg.org/ffprobe.html
- FFmpeg filters: https://ffmpeg.org/ffmpeg-filters.html

## Planning limitations

Context7 and codebase-memory MCP tools were unavailable during the planning checkpoint. Official AWS/MinIO references are linked above; container typechecking and mocked pagination tests passed against the installed SDK types at the resolved `3.1196.0`. The manifest and lockfile are aligned, superseding the earlier delegated `3.1195.0` planning selection; this compile-time/test evidence is not a claim of runtime compatibility. Live provider behavior still needs verification. Generic SDK references alone do not prove signed Content-Length enforcement, multipart limits, redirect behavior, or MinIO compatibility.
