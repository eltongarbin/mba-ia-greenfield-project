import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddVideoLifecycleChecks1797983640935 implements MigrationInterface {
  name = 'AddVideoLifecycleChecks1797983640935';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "video_processing_jobs"
      ADD CONSTRAINT "CHK_video_processing_jobs_nonempty_lease_owner"
      CHECK ("lease_owner" IS NULL OR length(btrim("lease_owner")) > 0)
    `);
    await queryRunner.query(`
      ALTER TABLE "video_processing_jobs"
      ADD CONSTRAINT "CHK_video_processing_jobs_started_at_consistency"
      CHECK (("attempt_count" > 0) = ("started_at" IS NOT NULL))
    `);
    await queryRunner.query(`
      ALTER TABLE "video_processing_jobs"
      ADD CONSTRAINT "CHK_video_processing_jobs_terminal_finish_consistency"
      CHECK (("state" IN ('succeeded', 'failed')) = ("finished_at" IS NOT NULL))
    `);
    await queryRunner.query(`
      ALTER TABLE "video_processing_jobs"
      ADD CONSTRAINT "CHK_video_processing_jobs_running_lease_consistency"
      CHECK (("state" = 'running' AND "lease_owner" IS NOT NULL AND "lease_expires_at" IS NOT NULL)
        OR ("state" <> 'running' AND "lease_owner" IS NULL AND "lease_expires_at" IS NULL))
    `);
    await queryRunner.query(`
      ALTER TABLE "video_processing_jobs"
      ADD CONSTRAINT "CHK_video_processing_jobs_valid_attempts_and_generation"
      CHECK ("processing_generation" >= 0 AND "max_attempts" > 0 AND "attempt_count" >= 0 AND "attempt_count" <= "max_attempts")
    `);
    await queryRunner.query(`
      ALTER TABLE "videos"
      ADD CONSTRAINT "CHK_videos_ready_metadata_complete"
      CHECK ("status" <> 'ready' OR ("source_bucket" IS NOT NULL AND "source_key" IS NOT NULL AND "size_bytes" IS NOT NULL AND "duration_seconds" IS NOT NULL AND "duration_seconds" > 0 AND "width" IS NOT NULL AND "width" > 0 AND "height" IS NOT NULL AND "height" > 0 AND "video_codec" IS NOT NULL AND "audio_codec" IS NOT NULL AND "container" IS NOT NULL AND "thumbnail_bucket" IS NOT NULL AND "thumbnail_key" IS NOT NULL AND "ready_at" IS NOT NULL))
    `);
    await queryRunner.query(`
      ALTER TABLE "videos"
      ADD CONSTRAINT "CHK_videos_positive_sizes_and_generation"
      CHECK (("declared_size_bytes" IS NULL OR "declared_size_bytes" > 0) AND ("size_bytes" IS NULL OR "size_bytes" > 0) AND "processing_generation" >= 0)
    `);
    await queryRunner.query(`
      ALTER TABLE "videos"
      ADD CONSTRAINT "CHK_videos_thumbnail_coordinates_pair"
      CHECK (("thumbnail_bucket" IS NULL) = ("thumbnail_key" IS NULL))
    `);
    await queryRunner.query(`
      ALTER TABLE "videos"
      ADD CONSTRAINT "CHK_videos_source_coordinates_pair"
      CHECK (("source_bucket" IS NULL) = ("source_key" IS NULL))
    `);
    await queryRunner.query(`
      ALTER TABLE "video_upload_sessions"
      ADD CONSTRAINT "CHK_video_upload_sessions_storage_coordinates_valid"
      CHECK (length(btrim("storage_upload_id")) > 0 AND length(btrim("source_bucket")) > 0 AND length(btrim("source_key")) > 0)
    `);
    await queryRunner.query(`
      ALTER TABLE "video_upload_sessions"
      ADD CONSTRAINT "CHK_video_upload_sessions_completed_at_consistency"
      CHECK (("state" = 'completed') = ("completed_at" IS NOT NULL))
    `);
    await queryRunner.query(`
      ALTER TABLE "video_upload_sessions"
      ADD CONSTRAINT "CHK_video_upload_sessions_positive_multipart_values"
      CHECK ("expected_size_bytes" > 0 AND "part_size_bytes" > 0 AND "part_count" > 0)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "video_upload_sessions" DROP CONSTRAINT "CHK_video_upload_sessions_positive_multipart_values"',
    );
    await queryRunner.query(
      'ALTER TABLE "video_upload_sessions" DROP CONSTRAINT "CHK_video_upload_sessions_completed_at_consistency"',
    );
    await queryRunner.query(
      'ALTER TABLE "video_upload_sessions" DROP CONSTRAINT "CHK_video_upload_sessions_storage_coordinates_valid"',
    );
    await queryRunner.query(
      'ALTER TABLE "videos" DROP CONSTRAINT "CHK_videos_source_coordinates_pair"',
    );
    await queryRunner.query(
      'ALTER TABLE "videos" DROP CONSTRAINT "CHK_videos_thumbnail_coordinates_pair"',
    );
    await queryRunner.query(
      'ALTER TABLE "videos" DROP CONSTRAINT "CHK_videos_positive_sizes_and_generation"',
    );
    await queryRunner.query(
      'ALTER TABLE "videos" DROP CONSTRAINT "CHK_videos_ready_metadata_complete"',
    );
    await queryRunner.query(
      'ALTER TABLE "video_processing_jobs" DROP CONSTRAINT "CHK_video_processing_jobs_valid_attempts_and_generation"',
    );
    await queryRunner.query(
      'ALTER TABLE "video_processing_jobs" DROP CONSTRAINT "CHK_video_processing_jobs_running_lease_consistency"',
    );
    await queryRunner.query(
      'ALTER TABLE "video_processing_jobs" DROP CONSTRAINT "CHK_video_processing_jobs_terminal_finish_consistency"',
    );
    await queryRunner.query(
      'ALTER TABLE "video_processing_jobs" DROP CONSTRAINT "CHK_video_processing_jobs_started_at_consistency"',
    );
    await queryRunner.query(
      'ALTER TABLE "video_processing_jobs" DROP CONSTRAINT "CHK_video_processing_jobs_nonempty_lease_owner"',
    );
  }
}
