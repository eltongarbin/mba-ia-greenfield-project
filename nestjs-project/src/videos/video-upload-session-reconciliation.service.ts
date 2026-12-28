import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { S3ObjectStorageService } from '../storage/s3-object-storage.service';
import { VideosService } from './videos.service';

const UPLOAD_SESSION_RECONCILIATION_BATCH_SIZE = 50;
const UPLOAD_SESSION_CLEANUP_RETRY_DELAY_MS = 5 * 60 * 1000;

interface CandidateVideoRow {
  video_id: string;
}

interface UploadSessionReconciliationTarget {
  id: string;
  state: 'active' | 'expired' | 'aborted' | 'completing';
  source_bucket: string;
  source_key: string;
  storage_upload_id: string;
  public_id: string;
  owner_user_id: string;
}

@Injectable()
export class VideoUploadSessionReconciliationService {
  private readonly logger = new Logger(
    VideoUploadSessionReconciliationService.name,
  );

  constructor(
    private readonly dataSource: DataSource,
    private readonly objectStorage: S3ObjectStorageService,
    private readonly videosService: VideosService,
  ) {}

  async reconcileExpiredSessions(): Promise<void> {
    const sessions = await this.claimReconciliationTargets();
    for (const session of sessions) {
      if (session.state === 'completing') {
        try {
          await this.videosService.completeUpload(
            session.owner_user_id,
            session.public_id,
            session.id,
          );
        } catch (error) {
          this.logger.error(
            `Failed to recover completing upload session ${session.id}`,
            error instanceof Error ? error.stack : String(error),
          );
        }
        continue;
      }

      try {
        await this.objectStorage.abortMultipartUpload(
          session.source_bucket,
          session.source_key,
          session.storage_upload_id,
        );
      } catch (error) {
        this.logger.error(
          `Failed to abort stale multipart upload for session ${session.id}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }
  }

  private async claimReconciliationTargets(): Promise<
    UploadSessionReconciliationTarget[]
  > {
    return this.dataSource.transaction(async (manager) => {
      const candidateResult: unknown = await manager.query(
        `SELECT video."id" AS "video_id"
         FROM "videos" video
         WHERE EXISTS (
           SELECT 1
           FROM "video_upload_sessions" session
           WHERE session."video_id" = video."id"
             AND (
               (session."state" = 'active'
                 AND session."expires_at" <= CURRENT_TIMESTAMP
                 AND video."status" = 'uploading')
               OR (session."state" IN ('expired', 'aborted', 'completing')
                 AND session."updated_at" <= CURRENT_TIMESTAMP - ($2::double precision / 1000) * INTERVAL '1 second')
             )
         )
         ORDER BY video."updated_at", video."id"
         FOR UPDATE OF video SKIP LOCKED
         LIMIT $1`,
        [
          UPLOAD_SESSION_RECONCILIATION_BATCH_SIZE,
          UPLOAD_SESSION_CLEANUP_RETRY_DELAY_MS,
        ],
      );
      const candidateRows = this.toRows<CandidateVideoRow>(candidateResult);
      const reconciliationTargets: UploadSessionReconciliationTarget[] = [];

      for (const candidate of candidateRows) {
        const sessionResult: unknown = await manager.query(
          `SELECT session."id",
                  session."state",
                  session."source_bucket",
                  session."source_key",
                  session."storage_upload_id",
                  video."public_id",
                  channel."user_id" AS "owner_user_id"
           FROM "video_upload_sessions" session
           JOIN "videos" video ON video."id" = session."video_id"
           JOIN "channels" channel ON channel."id" = video."channel_id"
           WHERE session."video_id" = $1
             AND (
               (session."state" = 'active'
                 AND session."expires_at" <= CURRENT_TIMESTAMP)
               OR (session."state" IN ('expired', 'aborted', 'completing')
                 AND session."updated_at" <= CURRENT_TIMESTAMP - ($2::double precision / 1000) * INTERVAL '1 second')
             )
           ORDER BY session."expires_at", session."id"
           FOR UPDATE OF session SKIP LOCKED
           LIMIT 1`,
          [candidate.video_id, UPLOAD_SESSION_CLEANUP_RETRY_DELAY_MS],
        );
        const session =
          this.toRows<UploadSessionReconciliationTarget>(sessionResult)[0];
        if (!session) {
          continue;
        }

        await manager.query(
          `UPDATE "video_upload_sessions"
           SET "state" = CASE WHEN "state" = 'active' THEN 'expired' ELSE "state" END,
               "updated_at" = CURRENT_TIMESTAMP
           WHERE "id" = $1`,
          [session.id],
        );

        if (session.state === 'active') {
          const releasedVideoResult: unknown = await manager.query(
            `UPDATE "videos"
             SET "status" = 'draft',
                 "source_bucket" = NULL,
                 "source_key" = NULL,
                 "original_filename" = NULL,
                 "declared_size_bytes" = NULL,
                 "size_bytes" = NULL,
                 "content_type" = NULL,
                 "failure_code" = NULL,
                 "failure_message" = NULL,
                 "updated_at" = CURRENT_TIMESTAMP
             WHERE "id" = $1 AND "status" = 'uploading'
             RETURNING "id"`,
            [candidate.video_id],
          );
          if (this.toRows<{ id: string }>(releasedVideoResult).length !== 1) {
            throw new Error(
              `Video ${candidate.video_id} changed while its expired upload session was locked`,
            );
          }
        }

        reconciliationTargets.push(session);
      }

      return reconciliationTargets;
    });
  }

  private toRows<T>(result: unknown): T[] {
    const rows =
      Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
    if (!Array.isArray(rows)) {
      throw new Error(
        'Unexpected database result while reconciling upload sessions',
      );
    }
    return rows as T[];
  }
}
