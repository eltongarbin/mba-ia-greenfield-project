import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateVideos1797949256928 implements MigrationInterface {
  name = 'CreateVideos1797949256928';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."video_processing_jobs_state_enum" AS ENUM('pending', 'running', 'retry_wait', 'succeeded', 'failed')`,
    );
    await queryRunner.query(
      `CREATE TABLE "video_processing_jobs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "video_id" uuid NOT NULL, "processing_generation" integer NOT NULL, "state" "public"."video_processing_jobs_state_enum" NOT NULL DEFAULT 'pending', "attempt_count" integer NOT NULL DEFAULT '0', "max_attempts" integer NOT NULL DEFAULT '5', "available_at" TIMESTAMP NOT NULL DEFAULT now(), "lease_owner" character varying(255), "lease_expires_at" TIMESTAMP, "last_error_code" character varying(100), "started_at" TIMESTAMP, "finished_at" TIMESTAMP, "created_at" TIMESTAMP NOT NULL DEFAULT now(), "updated_at" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_5948d0663dfbe0b7e2e59406991" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_video_processing_jobs_eligibility" ON "video_processing_jobs" ("state", "available_at", "lease_expires_at") `,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_video_processing_jobs_video_generation" ON "video_processing_jobs" ("video_id", "processing_generation") `,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."video_upload_sessions_state_enum" AS ENUM('active', 'completing', 'completed', 'aborted', 'expired', 'failed')`,
    );
    await queryRunner.query(
      `CREATE TABLE "video_upload_sessions" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "video_id" uuid NOT NULL, "storage_upload_id" character varying(1024) NOT NULL, "source_bucket" character varying(255) NOT NULL, "source_key" character varying(1024) NOT NULL, "expected_size_bytes" bigint NOT NULL, "part_size_bytes" bigint NOT NULL, "part_count" integer NOT NULL, "state" "public"."video_upload_sessions_state_enum" NOT NULL DEFAULT 'active', "expires_at" TIMESTAMP NOT NULL, "completed_at" TIMESTAMP, "created_at" TIMESTAMP NOT NULL DEFAULT now(), "updated_at" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_5a2a42f1ce605d933b96cda5f9f" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_video_upload_sessions_active_video" ON "video_upload_sessions" ("video_id") WHERE "state" IN ('active', 'completing')`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_video_upload_sessions_state_expires_at" ON "video_upload_sessions" ("state", "expires_at") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_video_upload_sessions_video_id" ON "video_upload_sessions" ("video_id") `,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."videos_visibility_enum" AS ENUM('private', 'public')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."videos_status_enum" AS ENUM('draft', 'uploading', 'processing', 'ready', 'failed')`,
    );
    await queryRunner.query(
      `CREATE TABLE "videos" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "public_id" uuid NOT NULL, "channel_id" uuid NOT NULL, "title" character varying(255) NOT NULL, "description" text, "visibility" "public"."videos_visibility_enum" NOT NULL DEFAULT 'private', "status" "public"."videos_status_enum" NOT NULL DEFAULT 'draft', "source_bucket" character varying(255), "source_key" character varying(1024), "original_filename" character varying(255), "declared_size_bytes" bigint, "size_bytes" bigint, "content_type" character varying(100), "duration_seconds" double precision, "width" integer, "height" integer, "video_codec" character varying(100), "audio_codec" character varying(100), "container" character varying(100), "thumbnail_bucket" character varying(255), "thumbnail_key" character varying(1024), "failure_code" character varying(100), "failure_message" character varying(500), "processing_generation" integer NOT NULL DEFAULT '0', "ready_at" TIMESTAMP, "created_at" TIMESTAMP NOT NULL DEFAULT now(), "updated_at" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_e4c86c0cf95aff16e9fb8220f6b" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_videos_source_object" ON "videos" ("source_bucket", "source_key") WHERE "source_bucket" IS NOT NULL AND "source_key" IS NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_videos_status_created_at" ON "videos" ("status", "created_at") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_videos_channel_id_status" ON "videos" ("channel_id", "status") `,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_videos_public_id" ON "videos" ("public_id") `,
    );
    await queryRunner.query(
      `ALTER TABLE "video_processing_jobs" ADD CONSTRAINT "FK_73d68b0137da77532588a8d3ffa" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "video_upload_sessions" ADD CONSTRAINT "FK_12e71fec3a0a52c5fafc6adb4ef" FOREIGN KEY ("video_id") REFERENCES "videos"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "videos" ADD CONSTRAINT "FK_023a8e4f3f1a34ff3d8ca04a4cc" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "videos" DROP CONSTRAINT "FK_023a8e4f3f1a34ff3d8ca04a4cc"`,
    );
    await queryRunner.query(
      `ALTER TABLE "video_upload_sessions" DROP CONSTRAINT "FK_12e71fec3a0a52c5fafc6adb4ef"`,
    );
    await queryRunner.query(
      `ALTER TABLE "video_processing_jobs" DROP CONSTRAINT "FK_73d68b0137da77532588a8d3ffa"`,
    );
    await queryRunner.query(`DROP INDEX "public"."UQ_videos_public_id"`);
    await queryRunner.query(
      `DROP INDEX "public"."IDX_videos_channel_id_status"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_videos_status_created_at"`,
    );
    await queryRunner.query(`DROP INDEX "public"."UQ_videos_source_object"`);
    await queryRunner.query(`DROP TABLE "videos"`);
    await queryRunner.query(`DROP TYPE "public"."videos_status_enum"`);
    await queryRunner.query(`DROP TYPE "public"."videos_visibility_enum"`);
    await queryRunner.query(
      `DROP INDEX "public"."IDX_video_upload_sessions_video_id"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_video_upload_sessions_state_expires_at"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."UQ_video_upload_sessions_active_video"`,
    );
    await queryRunner.query(`DROP TABLE "video_upload_sessions"`);
    await queryRunner.query(
      `DROP TYPE "public"."video_upload_sessions_state_enum"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."UQ_video_processing_jobs_video_generation"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_video_processing_jobs_eligibility"`,
    );
    await queryRunner.query(`DROP TABLE "video_processing_jobs"`);
    await queryRunner.query(
      `DROP TYPE "public"."video_processing_jobs_state_enum"`,
    );
  }
}
