import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { VideoProcessingJob } from './entities/video-processing-job.entity';
import { Video } from './entities/video.entity';
import {
  VideoProcessingLeaseLostException,
  VideoProcessingResultInvalidException,
  VideoProcessingWorkerInputInvalidException,
} from './exceptions/video-domain.exceptions';
import {
  VIDEO_PROCESSING_DEFAULT_LEASE_DURATION_MS,
  VIDEO_PROCESSING_MAX_LEASE_DURATION_MS,
  VIDEO_PROCESSING_RETRY_BASE_DELAY_MS,
  VIDEO_PROCESSING_RETRY_MAX_DELAY_MS,
} from './videos.constants';

export interface ClaimedVideoProcessingJob {
  id: string;
  video_id: string;
  processing_generation: number;
  attempt_count: number;
  max_attempts: number;
}

export interface ProcessedVideoMetadata {
  durationSeconds: number;
  width: number;
  height: number;
  videoCodec: string;
  audioCodec: string;
  container: string;
  thumbnailBucket: string;
  thumbnailKey: string;
}

export interface ClaimedVideoProcessingSource {
  videoId: string;
  publicId: string;
  processingGeneration: number;
  sourceBucket: string;
  sourceKey: string;
  originalFilename: string;
  expectedSizeBytes: number;
}

interface LockedJobRow {
  id: string;
  video_id: string;
  processing_generation: number;
  attempt_count: number;
  max_attempts: number;
}

@Injectable()
export class VideoProcessingJobsService {
  constructor(private readonly dataSource: DataSource) {}

  async claimNext(
    workerId: string,
    leaseDurationMs = VIDEO_PROCESSING_DEFAULT_LEASE_DURATION_MS,
  ): Promise<ClaimedVideoProcessingJob | null> {
    const normalizedWorkerId = this.normalizeWorkerId(workerId);
    if (
      !Number.isSafeInteger(leaseDurationMs) ||
      leaseDurationMs <= 0 ||
      leaseDurationMs > VIDEO_PROCESSING_MAX_LEASE_DURATION_MS
    ) {
      throw new VideoProcessingWorkerInputInvalidException();
    }

    return this.dataSource.transaction(async (manager) => {
      await manager.query(`
        WITH exhausted AS (
          UPDATE "video_processing_jobs"
          SET "state" = 'failed',
              "finished_at" = CURRENT_TIMESTAMP,
              "lease_owner" = NULL,
              "lease_expires_at" = NULL,
              "last_error_code" = COALESCE("last_error_code", 'LEASE_EXPIRED'),
              "updated_at" = CURRENT_TIMESTAMP
          WHERE "state" = 'running'
            AND "lease_expires_at" <= clock_timestamp()
            AND "attempt_count" >= "max_attempts"
          RETURNING "video_id", "processing_generation"
        )
        UPDATE "videos" video
        SET "status" = 'failed',
            "failure_code" = 'PROCESSING_FAILED',
            "failure_message" = 'Video processing failed',
            "updated_at" = CURRENT_TIMESTAMP
        FROM exhausted
        WHERE video."id" = exhausted."video_id"
          AND video."processing_generation" = exhausted."processing_generation"
          AND video."status" = 'processing'
      `);

      const result: unknown = await manager.query(
        `WITH candidate AS (
           SELECT "id"
           FROM "video_processing_jobs"
           WHERE (
             ("state" IN ('pending', 'retry_wait') AND "available_at" <= CURRENT_TIMESTAMP)
             OR ("state" = 'running' AND "lease_expires_at" <= clock_timestamp())
           )
             AND "attempt_count" < "max_attempts"
           ORDER BY CASE
             WHEN "state" = 'running' THEN "lease_expires_at"
             ELSE "available_at"
           END,
           "created_at",
           "id"
           FOR UPDATE SKIP LOCKED
           LIMIT 1
         )
         UPDATE "video_processing_jobs" job
         SET "state" = 'running',
             "attempt_count" = job."attempt_count" + 1,
             "lease_owner" = $1,
             "lease_expires_at" = clock_timestamp() + ($2 * INTERVAL '1 millisecond'),
             "started_at" = COALESCE(job."started_at", CURRENT_TIMESTAMP),
             "finished_at" = NULL,
             "updated_at" = CURRENT_TIMESTAMP
         FROM candidate
         WHERE job."id" = candidate."id"
         RETURNING job."id", job."video_id", job."processing_generation",
                   job."attempt_count", job."max_attempts"`,
        [normalizedWorkerId, leaseDurationMs],
      );
      const rows =
        Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;

      if (!Array.isArray(rows)) {
        throw new Error('Unexpected result from video processing job claim');
      }
      return (rows[0] as ClaimedVideoProcessingJob | undefined) ?? null;
    });
  }

  async releaseUnstartedClaim(
    jobId: string,
    workerId: string,
    attemptCount: number,
  ): Promise<boolean> {
    const normalizedWorkerId = this.normalizeWorkerId(workerId);
    if (!Number.isSafeInteger(attemptCount) || attemptCount <= 0) {
      throw new VideoProcessingWorkerInputInvalidException();
    }

    const result: unknown = await this.dataSource.query(
      `UPDATE "video_processing_jobs"
       SET "state" = 'pending',
           "attempt_count" = "attempt_count" - 1,
           "available_at" = clock_timestamp(),
           "lease_owner" = NULL,
           "lease_expires_at" = NULL,
           "started_at" = CASE WHEN "attempt_count" = 1 THEN NULL ELSE "started_at" END,
           "updated_at" = CURRENT_TIMESTAMP
       WHERE "id" = $1
         AND "state" = 'running'
         AND "lease_owner" = $2
         AND "lease_expires_at" > clock_timestamp()
         AND "attempt_count" = $3
       RETURNING "id"`,
      [jobId, normalizedWorkerId, attemptCount],
    );
    const rows =
      Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
    return Array.isArray(rows) && rows.length === 1;
  }

  async getClaimedVideoSource(
    job: ClaimedVideoProcessingJob,
    workerId: string,
  ): Promise<ClaimedVideoProcessingSource> {
    const normalizedWorkerId = this.normalizeWorkerId(workerId);
    const video = await this.dataSource
      .getRepository(Video)
      .createQueryBuilder('video')
      .innerJoin(VideoProcessingJob, 'job', 'job.video_id = video.id')
      .addSelect(['video.source_bucket', 'video.source_key'])
      .where('job.id = :jobId', { jobId: job.id })
      .andWhere('job.video_id = :videoId', { videoId: job.video_id })
      .andWhere('job.processing_generation = :generation', {
        generation: job.processing_generation,
      })
      .andWhere("job.state = 'running'")
      .andWhere('job.lease_owner = :workerId', {
        workerId: normalizedWorkerId,
      })
      .andWhere('job.lease_expires_at > clock_timestamp()')
      .andWhere('video.processing_generation = job.processing_generation')
      .andWhere("video.status = 'processing'")
      .getOne();

    if (!video) {
      throw new VideoProcessingLeaseLostException();
    }
    if (
      !video.source_bucket ||
      !video.source_key ||
      !video.size_bytes ||
      !Number.isSafeInteger(Number(video.size_bytes)) ||
      Number(video.size_bytes) <= 0
    ) {
      throw new VideoProcessingResultInvalidException();
    }

    return {
      videoId: video.id,
      publicId: video.public_id,
      processingGeneration: video.processing_generation,
      sourceBucket: video.source_bucket,
      sourceKey: video.source_key,
      originalFilename: video.original_filename ?? `${video.public_id}.mp4`,
      expectedSizeBytes: Number(video.size_bytes),
    };
  }

  async renewLease(
    jobId: string,
    workerId: string,
    leaseDurationMs = VIDEO_PROCESSING_DEFAULT_LEASE_DURATION_MS,
  ): Promise<void> {
    const normalizedWorkerId = this.normalizeWorkerId(workerId);
    if (
      !Number.isSafeInteger(leaseDurationMs) ||
      leaseDurationMs <= 0 ||
      leaseDurationMs > VIDEO_PROCESSING_MAX_LEASE_DURATION_MS
    ) {
      throw new VideoProcessingWorkerInputInvalidException();
    }

    await this.dataSource.transaction(async (manager) => {
      const lockedRows = await manager.query<Array<{ id: string }>>(
        `SELECT "id"
         FROM "video_processing_jobs"
         WHERE "id" = $1
         FOR UPDATE`,
        [jobId],
      );
      if (lockedRows.length !== 1) {
        throw new VideoProcessingLeaseLostException();
      }

      const result: unknown = await manager.query(
        `UPDATE "video_processing_jobs"
         SET "lease_expires_at" = clock_timestamp() + ($3 * INTERVAL '1 millisecond'),
             "updated_at" = CURRENT_TIMESTAMP
         WHERE "id" = $1
           AND "state" = 'running'
           AND "lease_owner" = $2
           AND "lease_expires_at" > clock_timestamp()
         RETURNING "id"`,
        [jobId, normalizedWorkerId, leaseDurationMs],
      );
      const rows =
        Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;

      if (!Array.isArray(rows) || rows.length !== 1) {
        throw new VideoProcessingLeaseLostException();
      }
    });
  }

  async completeSuccessfully(
    jobId: string,
    workerId: string,
    metadata: ProcessedVideoMetadata,
  ): Promise<void> {
    const normalizedWorkerId = this.normalizeWorkerId(workerId);
    this.validateMetadata(metadata);

    await this.dataSource.transaction(async (manager) => {
      const rows = await manager.query<LockedJobRow[]>(
        `SELECT "id", "video_id", "processing_generation", "attempt_count", "max_attempts"
         FROM "video_processing_jobs"
         WHERE "id" = $1
           AND "state" = 'running'
           AND "lease_owner" = $2
           AND "lease_expires_at" > clock_timestamp()
         FOR UPDATE`,
        [jobId, normalizedWorkerId],
      );
      const job = rows[0];
      if (!job) {
        throw new VideoProcessingLeaseLostException();
      }

      const videoUpdate = await manager.getRepository(Video).update(
        {
          id: job.video_id,
          processing_generation: job.processing_generation,
          status: 'processing',
        },
        {
          status: 'ready',
          duration_seconds: metadata.durationSeconds,
          width: metadata.width,
          height: metadata.height,
          video_codec: metadata.videoCodec.toLowerCase(),
          audio_codec: metadata.audioCodec.toLowerCase(),
          container: metadata.container.toLowerCase(),
          thumbnail_bucket: metadata.thumbnailBucket,
          thumbnail_key: metadata.thumbnailKey,
          failure_code: null,
          failure_message: null,
          ready_at: new Date(),
        },
      );
      if (videoUpdate.affected !== 1) {
        throw new VideoProcessingLeaseLostException();
      }

      const jobUpdate = await manager
        .getRepository(VideoProcessingJob)
        .createQueryBuilder()
        .update(VideoProcessingJob)
        .set({
          state: 'succeeded',
          lease_owner: null,
          lease_expires_at: null,
          finished_at: () => 'CURRENT_TIMESTAMP',
        })
        .where('id = :jobId', { jobId })
        .andWhere("state = 'running'")
        .andWhere('lease_owner = :workerId', { workerId: normalizedWorkerId })
        .andWhere('lease_expires_at > clock_timestamp()')
        .execute();

      if (jobUpdate.affected !== 1) {
        throw new VideoProcessingLeaseLostException();
      }
    });
  }

  async fail(
    jobId: string,
    workerId: string,
    errorCode: string,
    retryable: boolean,
  ): Promise<'retry_scheduled' | 'failed'> {
    const normalizedWorkerId = this.normalizeWorkerId(workerId);
    if (!/^[A-Z0-9_]{1,100}$/.test(errorCode)) {
      throw new VideoProcessingWorkerInputInvalidException();
    }

    return this.dataSource.transaction(async (manager) => {
      const rows = await manager.query<LockedJobRow[]>(
        `SELECT "id", "video_id", "processing_generation", "attempt_count", "max_attempts"
         FROM "video_processing_jobs"
         WHERE "id" = $1
           AND "state" = 'running'
           AND "lease_owner" = $2
           AND "lease_expires_at" > clock_timestamp()
         FOR UPDATE`,
        [jobId, normalizedWorkerId],
      );
      const job = rows[0];
      if (!job) {
        throw new VideoProcessingLeaseLostException();
      }

      const canRetry = retryable && job.attempt_count < job.max_attempts;
      if (canRetry) {
        const exponentialDelayMs = Math.min(
          VIDEO_PROCESSING_RETRY_BASE_DELAY_MS * 2 ** (job.attempt_count - 1),
          VIDEO_PROCESSING_RETRY_MAX_DELAY_MS,
        );
        const delayMs = Math.floor(
          exponentialDelayMs / 2 + Math.random() * (exponentialDelayMs / 2),
        );
        const jobUpdate = await manager
          .getRepository(VideoProcessingJob)
          .createQueryBuilder()
          .update(VideoProcessingJob)
          .set({
            state: 'retry_wait',
            available_at: () =>
              `CURRENT_TIMESTAMP + (${delayMs} * INTERVAL '1 millisecond')`,
            lease_owner: null,
            lease_expires_at: null,
            last_error_code: errorCode,
          })
          .where('id = :jobId', { jobId })
          .andWhere("state = 'running'")
          .andWhere('lease_owner = :workerId', { workerId: normalizedWorkerId })
          .andWhere('lease_expires_at > clock_timestamp()')
          .execute();
        if (jobUpdate.affected !== 1) {
          throw new VideoProcessingLeaseLostException();
        }
        return 'retry_scheduled';
      }

      const jobUpdate = await manager
        .getRepository(VideoProcessingJob)
        .createQueryBuilder()
        .update(VideoProcessingJob)
        .set({
          state: 'failed',
          last_error_code: errorCode,
          lease_owner: null,
          lease_expires_at: null,
          finished_at: () => 'CURRENT_TIMESTAMP',
        })
        .where('id = :jobId', { jobId })
        .andWhere("state = 'running'")
        .andWhere('lease_owner = :workerId', { workerId: normalizedWorkerId })
        .andWhere('lease_expires_at > clock_timestamp()')
        .execute();

      if (jobUpdate.affected !== 1) {
        throw new VideoProcessingLeaseLostException();
      }

      await manager.getRepository(Video).update(
        {
          id: job.video_id,
          processing_generation: job.processing_generation,
          status: 'processing',
        },
        {
          status: 'failed',
          failure_code: 'PROCESSING_FAILED',
          failure_message: 'Video processing failed',
        },
      );
      return 'failed';
    });
  }

  private normalizeWorkerId(workerId: string): string {
    if (typeof workerId !== 'string') {
      throw new VideoProcessingWorkerInputInvalidException();
    }
    const normalizedWorkerId = workerId.trim();
    this.validateWorkerId(normalizedWorkerId);
    return normalizedWorkerId;
  }

  private validateWorkerId(workerId: string): void {
    if (!workerId || workerId.length > 255) {
      throw new VideoProcessingWorkerInputInvalidException();
    }
  }

  private validateMetadata(metadata: ProcessedVideoMetadata): void {
    if (
      !Number.isFinite(metadata.durationSeconds) ||
      metadata.durationSeconds <= 0 ||
      !Number.isSafeInteger(metadata.width) ||
      metadata.width <= 0 ||
      !Number.isSafeInteger(metadata.height) ||
      metadata.height <= 0 ||
      metadata.videoCodec.trim().toLowerCase() !== 'h264' ||
      metadata.audioCodec.trim().toLowerCase() !== 'aac' ||
      !metadata.container.trim().toLowerCase().split(',').includes('mp4') ||
      !metadata.thumbnailBucket.trim() ||
      metadata.thumbnailBucket.length > 255 ||
      !metadata.thumbnailKey.trim() ||
      metadata.thumbnailKey.length > 1024
    ) {
      throw new VideoProcessingResultInvalidException();
    }
  }
}
