import { DataSource, EntitySchema, MigrationInterface } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import { CreateAuthTokens1777579850478 } from '../database/migrations/1777579850478-CreateAuthTokens';
import { CreateUsersAndChannels1775687773260 } from '../database/migrations/1775687773260-CreateUsersAndChannels';
import { CreateVideos1797949256928 } from '../database/migrations/1797949256928-CreateVideos';
import { AddVideoLifecycleChecks1797983640935 } from '../database/migrations/1797983640935-AddVideoLifecycleChecks';
import { VideoProcessingJob } from '../videos/entities/video-processing-job.entity';
import { VideoUploadSession } from '../videos/entities/video-upload-session.entity';
import { Video } from '../videos/entities/video.entity';
import { User } from '../users/entities/user.entity';

interface TestDataSourceOptions {
  synchronize?: false;
  migrations?: (new () => MigrationInterface)[];
  migrationsRun?: boolean;
}

const DEFAULT_MIGRATIONS = [
  CreateUsersAndChannels1775687773260,
  CreateAuthTokens1777579850478,
  CreateVideos1797949256928,
  AddVideoLifecycleChecks1797983640935,
];

type EntityConstructor = new (...args: never[]) => unknown;

export function createTestDataSource(
  entities: (EntityConstructor | string | EntitySchema<any>)[],
  options: TestDataSourceOptions = {},
): DataSource {
  const {
    synchronize = false,
    migrations = DEFAULT_MIGRATIONS,
    migrationsRun = true,
  } = options;
  const registeredEntities = [
    ...new Set([
      ...entities,
      User,
      Channel,
      RefreshToken,
      VerificationToken,
      Video,
      VideoUploadSession,
      VideoProcessingJob,
    ]),
  ];

  return new DataSource({
    type: 'postgres',
    host: process.env.DB_HOST ?? 'db',
    port: Number(process.env.DB_PORT ?? 5432),
    username: process.env.DB_USERNAME ?? 'streamtube',
    password: process.env.DB_PASSWORD ?? 'streamtube',
    database: process.env.DB_NAME ?? 'streamtube',
    entities: registeredEntities,
    synchronize,
    migrations,
    migrationsRun,
  });
}

export async function cleanAllTables(dataSource: DataSource): Promise<void> {
  await dataSource.query('DELETE FROM "video_processing_jobs"');
  await dataSource.query('DELETE FROM "video_upload_sessions"');
  await dataSource.query('DELETE FROM "videos"');
  await dataSource.query('DELETE FROM "refresh_tokens"');
  await dataSource.query('DELETE FROM "verification_tokens"');
  await dataSource.query('DELETE FROM "channels"');
  await dataSource.query('DELETE FROM "users"');
}
