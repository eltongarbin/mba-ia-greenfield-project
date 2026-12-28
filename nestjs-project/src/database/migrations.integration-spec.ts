import { DataSource } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { VideoProcessingJob } from '../videos/entities/video-processing-job.entity';
import { VideoUploadSession } from '../videos/entities/video-upload-session.entity';
import { Video } from '../videos/entities/video.entity';
import { CreateUsersAndChannels1775687773260 } from './migrations/1775687773260-CreateUsersAndChannels';
import { CreateAuthTokens1777579850478 } from './migrations/1777579850478-CreateAuthTokens';
import { CreateVideos1797949256928 } from './migrations/1797949256928-CreateVideos';
import { AddVideoLifecycleChecks1797983640935 } from './migrations/1797983640935-AddVideoLifecycleChecks';
import { createTestDataSource } from '../test/create-test-data-source';

const MANAGED_TABLES = [
  'users',
  'channels',
  'refresh_tokens',
  'verification_tokens',
  'videos',
  'video_upload_sessions',
  'video_processing_jobs',
];

const MANAGED_TYPES = [
  'verification_tokens_type_enum',
  'video_processing_jobs_state_enum',
  'video_upload_sessions_state_enum',
  'videos_visibility_enum',
  'videos_status_enum',
];

const VIDEO_LIFECYCLE_CONSTRAINTS = [
  'CHK_video_processing_jobs_nonempty_lease_owner',
  'CHK_video_processing_jobs_started_at_consistency',
  'CHK_video_processing_jobs_terminal_finish_consistency',
  'CHK_video_processing_jobs_running_lease_consistency',
  'CHK_video_processing_jobs_valid_attempts_and_generation',
  'CHK_videos_ready_metadata_complete',
  'CHK_videos_positive_sizes_and_generation',
  'CHK_videos_thumbnail_coordinates_pair',
  'CHK_videos_source_coordinates_pair',
  'CHK_video_upload_sessions_storage_coordinates_valid',
  'CHK_video_upload_sessions_completed_at_consistency',
  'CHK_video_upload_sessions_positive_multipart_values',
].sort();

describe('Database migrations (integration)', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = createTestDataSource(
      [
        User,
        Channel,
        RefreshToken,
        VerificationToken,
        Video,
        VideoUploadSession,
        VideoProcessingJob,
      ],
      {
        synchronize: false,
        migrationsRun: false,
        migrations: [
          CreateUsersAndChannels1775687773260,
          CreateAuthTokens1777579850478,
          CreateVideos1797949256928,
          AddVideoLifecycleChecks1797983640935,
        ],
      },
    );

    await dataSource.initialize();

    for (const table of MANAGED_TABLES) {
      await dataSource.query(`DROP TABLE IF EXISTS "${table}" CASCADE`);
    }
    await dataSource.query('DROP TABLE IF EXISTS "migrations" CASCADE');

    for (const type of MANAGED_TYPES) {
      await dataSource.query(`DROP TYPE IF EXISTS "public"."${type}" CASCADE`);
    }
  });

  afterAll(async () => {
    if (!dataSource.isInitialized) {
      return;
    }

    try {
      // Re-apply migrations undone by the rollback test for later DB suites.
      const restoredMigrations = await dataSource.runMigrations();
      const [restoredState] = await dataSource.query<
        Array<{
          migration_count: number | string;
          table_count: number | string;
          lifecycle_constraint_count: number | string;
        }>
      >(
        `SELECT
           (SELECT COUNT(*) FROM "migrations") AS migration_count,
           (SELECT COUNT(*) FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = ANY($1::text[])) AS table_count,
           (SELECT COUNT(*) FROM pg_constraint
            WHERE conname = ANY($2::text[])) AS lifecycle_constraint_count`,
        [MANAGED_TABLES, VIDEO_LIFECYCLE_CONSTRAINTS],
      );

      expect(restoredMigrations).toHaveLength(2);
      expect(Number(restoredState.migration_count)).toBe(4);
      expect(Number(restoredState.table_count)).toBe(MANAGED_TABLES.length);
      expect(Number(restoredState.lifecycle_constraint_count)).toBe(
        VIDEO_LIFECYCLE_CONSTRAINTS.length,
      );
    } finally {
      await dataSource.destroy();
    }
  });

  it('applies all migrations, creates the tables, and installs lifecycle checks', async () => {
    const ranMigrations = await dataSource.runMigrations();

    expect(ranMigrations).toHaveLength(4);

    const tables = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])
       ORDER BY table_name`,
      [MANAGED_TABLES],
    );
    expect(tables.map((row) => row.table_name)).toEqual([
      'channels',
      'refresh_tokens',
      'users',
      'verification_tokens',
      'video_processing_jobs',
      'video_upload_sessions',
      'videos',
    ]);

    const constraints = await dataSource.query<{ conname: string }[]>(
      `SELECT conname FROM pg_constraint
       WHERE conname = ANY($1::text[])
       ORDER BY conname`,
      [VIDEO_LIFECYCLE_CONSTRAINTS],
    );
    expect(constraints.map((row) => row.conname)).toEqual(
      VIDEO_LIFECYCLE_CONSTRAINTS,
    );
  });

  it('reverts lifecycle checks before reverting the video tables', async () => {
    await dataSource.undoLastMigration();

    const constraintsAfterLifecycleRollback = await dataSource.query<
      { conname: string }[]
    >(
      `SELECT conname FROM pg_constraint
       WHERE conname = ANY($1::text[])
       ORDER BY conname`,
      [VIDEO_LIFECYCLE_CONSTRAINTS],
    );
    expect(constraintsAfterLifecycleRollback).toHaveLength(0);

    const remainingVideoTables = await dataSource.query<
      { table_name: string }[]
    >(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])`,
      [['video_processing_jobs', 'video_upload_sessions', 'videos']],
    );
    expect(remainingVideoTables).toHaveLength(3);

    await dataSource.undoLastMigration();

    const removedVideoTables = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])`,
      [['video_processing_jobs', 'video_upload_sessions', 'videos']],
    );
    expect(removedVideoTables).toHaveLength(0);
  });
});
