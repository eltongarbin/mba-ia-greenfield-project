import { ApiProperty } from '@nestjs/swagger';
import type {
  VideoPartUploadUrl,
  VideoUploadProgressResult,
  VideoUploadSessionReceipt,
  VideoProcessingStatusResult,
} from '../videos.service';
import type { Video } from '../entities/video.entity';

export class VideoResourceDto {
  @ApiProperty({ format: 'uuid' })
  videoId: string;

  @ApiProperty({ format: 'uri-reference' })
  playbackUrl: string;

  @ApiProperty({ format: 'uri-reference' })
  downloadUrl: string;

  @ApiProperty()
  title: string;

  @ApiProperty({ nullable: true, required: false })
  description: string | null;

  @ApiProperty({ enum: ['private', 'public'] })
  visibility: Video['visibility'];

  @ApiProperty({
    enum: ['draft', 'uploading', 'processing', 'ready', 'failed'],
  })
  status: Video['status'];

  @ApiProperty({ nullable: true, required: false })
  originalFilename: string | null;

  @ApiProperty({ type: 'integer', nullable: true, required: false })
  declaredSizeBytes: number | null;

  @ApiProperty({ type: 'integer', nullable: true, required: false })
  sizeBytes: number | null;

  @ApiProperty({ nullable: true, required: false })
  contentType: string | null;

  @ApiProperty({ nullable: true, required: false })
  failureCode: string | null;

  @ApiProperty({ nullable: true, required: false })
  failureMessage: string | null;

  @ApiProperty({ nullable: true, required: false, format: 'date-time' })
  readyAt: Date | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt: Date;

  static fromEntity(video: Video): VideoResourceDto {
    return {
      videoId: video.public_id,
      playbackUrl: `/videos/${video.public_id}/playback`,
      downloadUrl: `/videos/${video.public_id}/download`,
      title: video.title,
      description: video.description,
      visibility: video.visibility,
      status: video.status,
      originalFilename: video.original_filename,
      declaredSizeBytes:
        video.declared_size_bytes === null
          ? null
          : Number(video.declared_size_bytes),
      sizeBytes: video.size_bytes === null ? null : Number(video.size_bytes),
      contentType: video.content_type,
      failureCode: video.failure_code,
      failureMessage: video.failure_message,
      readyAt: video.ready_at,
      createdAt: video.created_at,
      updatedAt: video.updated_at,
    };
  }
}

export class VideoUploadSessionDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({
    enum: ['active', 'completing', 'completed', 'aborted', 'expired', 'failed'],
  })
  state: VideoUploadSessionReceipt['state'];

  @ApiProperty({ type: 'integer' })
  partSizeBytes: number;

  @ApiProperty({ type: 'integer' })
  partCount: number;

  @ApiProperty({ format: 'date-time' })
  expiresAt: Date;

  static fromReceipt(
    receipt: VideoUploadSessionReceipt,
  ): VideoUploadSessionDto {
    return { ...receipt };
  }
}

export class VideoUploadSessionStartedDto {
  @ApiProperty({ type: VideoResourceDto })
  video: VideoResourceDto;

  @ApiProperty({ type: VideoUploadSessionDto })
  uploadSession: VideoUploadSessionDto;
}

export class VideoPartUploadUrlDto {
  @ApiProperty({ type: 'integer' })
  partNumber: number;

  @ApiProperty({ type: 'integer' })
  expectedSizeBytes: number;

  @ApiProperty({ format: 'uri' })
  url: string;

  @ApiProperty({ format: 'date-time' })
  expiresAt: Date;

  static fromUploadUrl(uploadUrl: VideoPartUploadUrl): VideoPartUploadUrlDto {
    return { ...uploadUrl };
  }
}

export class UploadedVideoPartDto {
  @ApiProperty({ type: 'integer' })
  partNumber: number;

  @ApiProperty({ type: 'integer' })
  sizeBytes: number;
}

export class VideoUploadProgressDto {
  @ApiProperty({ type: VideoUploadSessionDto })
  session: VideoUploadSessionDto;

  @ApiProperty({ type: [UploadedVideoPartDto], nullable: true })
  uploadedParts: UploadedVideoPartDto[] | null;

  static fromProgress(
    progress: VideoUploadProgressResult,
  ): VideoUploadProgressDto {
    return {
      session: VideoUploadSessionDto.fromReceipt(progress.session),
      uploadedParts: progress.uploadedParts,
    };
  }
}

export class VideoProcessingStatusDto {
  @ApiProperty({ format: 'uuid' })
  videoId: string;

  @ApiProperty({
    enum: ['draft', 'uploading', 'processing', 'ready', 'failed'],
  })
  status: VideoProcessingStatusResult['status'];

  @ApiProperty({ nullable: true, required: false })
  failureCode: string | null;

  @ApiProperty({ nullable: true, required: false })
  failureMessage: string | null;

  @ApiProperty({ nullable: true, required: false, format: 'date-time' })
  readyAt: Date | null;

  @ApiProperty({ format: 'date-time' })
  updatedAt: Date;
}
