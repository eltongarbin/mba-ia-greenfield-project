import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { VideosController } from './videos.controller';
import { VideoProcessingJob } from './entities/video-processing-job.entity';
import { VideoUploadSession } from './entities/video-upload-session.entity';
import { Video } from './entities/video.entity';
import { StorageModule } from '../storage/storage.module';
import { VideoProcessingJobsService } from './video-processing-jobs.service';
import { VideosService } from './videos.service';
import { VideoUploadSessionReconciliationService } from './video-upload-session-reconciliation.service';

@Module({
  imports: [
    StorageModule,
    TypeOrmModule.forFeature([Video, VideoUploadSession, VideoProcessingJob]),
  ],
  controllers: [VideosController],
  providers: [
    VideosService,
    VideoProcessingJobsService,
    VideoUploadSessionReconciliationService,
  ],
  exports: [
    VideosService,
    VideoProcessingJobsService,
    VideoUploadSessionReconciliationService,
  ],
})
export class VideosModule {}
