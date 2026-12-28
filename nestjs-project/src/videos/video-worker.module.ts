import { Module } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Channel } from '../channels/entities/channel.entity';
import databaseConfig from '../config/database.config';
import { workerEnvValidationSchema } from '../config/env.validation';
import storageConfig from '../config/storage.config';
import { User } from '../users/entities/user.entity';
import { StorageModule } from '../storage/storage.module';
import { VideoProcessingJob } from './entities/video-processing-job.entity';
import { VideoUploadSession } from './entities/video-upload-session.entity';
import { Video } from './entities/video.entity';
import { VideoMediaProcessingService } from './video-media-processing.service';
import { VideoWorkerRunner } from './video-worker.runner';
import { VideosModule } from './videos.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: true,
      load: [databaseConfig, storageConfig],
      validationSchema: workerEnvValidationSchema,
      validationOptions: { allowUnknown: true, abortEarly: false },
    }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [databaseConfig.KEY],
      useFactory: (dbConfig: ConfigType<typeof databaseConfig>) => ({
        type: 'postgres' as const,
        host: dbConfig.host,
        port: dbConfig.port,
        username: dbConfig.username,
        password: dbConfig.password,
        database: dbConfig.name,
        entities: [
          User,
          Channel,
          Video,
          VideoUploadSession,
          VideoProcessingJob,
        ],
        synchronize: false,
      }),
    }),
    TypeOrmModule.forFeature([
      User,
      Channel,
      Video,
      VideoUploadSession,
      VideoProcessingJob,
    ]),
    StorageModule,
    VideosModule,
  ],
  providers: [VideoMediaProcessingService, VideoWorkerRunner],
})
export class VideoWorkerModule {}
