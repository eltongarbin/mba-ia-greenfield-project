import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { VideoProcessingJob } from './video-processing-job.entity';
import { VideoUploadSession } from './video-upload-session.entity';

export const VIDEO_STATUSES = [
  'draft',
  'uploading',
  'processing',
  'ready',
  'failed',
] as const;

export type VideoStatus = (typeof VIDEO_STATUSES)[number];

export const VIDEO_VISIBILITIES = ['private', 'public'] as const;

export type VideoVisibility = (typeof VIDEO_VISIBILITIES)[number];

@Entity('videos')
@Check(
  'CHK_videos_source_coordinates_pair',
  '("source_bucket" IS NULL) = ("source_key" IS NULL)',
)
@Check(
  'CHK_videos_thumbnail_coordinates_pair',
  '("thumbnail_bucket" IS NULL) = ("thumbnail_key" IS NULL)',
)
@Check(
  'CHK_videos_positive_sizes_and_generation',
  '("declared_size_bytes" IS NULL OR "declared_size_bytes" > 0) AND ("size_bytes" IS NULL OR "size_bytes" > 0) AND "processing_generation" >= 0',
)
@Check(
  'CHK_videos_ready_metadata_complete',
  '"status" <> \'ready\' OR ("source_bucket" IS NOT NULL AND "source_key" IS NOT NULL AND "size_bytes" IS NOT NULL AND "duration_seconds" IS NOT NULL AND "duration_seconds" > 0 AND "width" IS NOT NULL AND "width" > 0 AND "height" IS NOT NULL AND "height" > 0 AND "video_codec" IS NOT NULL AND "audio_codec" IS NOT NULL AND "container" IS NOT NULL AND "thumbnail_bucket" IS NOT NULL AND "thumbnail_key" IS NOT NULL AND "ready_at" IS NOT NULL)',
)
@Index('UQ_videos_public_id', ['public_id'], { unique: true })
@Index('IDX_videos_channel_id_status', ['channel_id', 'status'])
@Index('IDX_videos_status_created_at', ['status', 'created_at'])
@Index('UQ_videos_source_object', ['source_bucket', 'source_key'], {
  unique: true,
  where: '"source_bucket" IS NOT NULL AND "source_key" IS NOT NULL',
})
export class Video {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  public_id: string;

  @Column({ type: 'uuid' })
  channel_id: string;

  @Column({ type: 'varchar', length: 255 })
  title: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  @Column({
    type: 'enum',
    enum: VIDEO_VISIBILITIES,
    enumName: 'videos_visibility_enum',
    default: 'private',
  })
  visibility: VideoVisibility;

  @Column({
    type: 'enum',
    enum: VIDEO_STATUSES,
    enumName: 'videos_status_enum',
    default: 'draft',
  })
  status: VideoStatus;

  @Column({ type: 'varchar', length: 255, nullable: true, select: false })
  source_bucket: string | null;

  @Column({ type: 'varchar', length: 1024, nullable: true, select: false })
  source_key: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  original_filename: string | null;

  @Column({ type: 'bigint', nullable: true })
  declared_size_bytes: string | null;

  @Column({ type: 'bigint', nullable: true })
  size_bytes: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  content_type: string | null;

  @Column({ type: 'double precision', nullable: true })
  duration_seconds: number | null;

  @Column({ type: 'integer', nullable: true })
  width: number | null;

  @Column({ type: 'integer', nullable: true })
  height: number | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  video_codec: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  audio_codec: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  container: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true, select: false })
  thumbnail_bucket: string | null;

  @Column({ type: 'varchar', length: 1024, nullable: true, select: false })
  thumbnail_key: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  failure_code: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  failure_message: string | null;

  @Column({ type: 'integer', default: 0 })
  processing_generation: number;

  @Column({ type: 'timestamp', nullable: true })
  ready_at: Date | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;

  @ManyToOne(() => Channel, (channel) => channel.videos, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn({ name: 'channel_id' })
  channel: Channel;

  @OneToMany(() => VideoUploadSession, (session) => session.video)
  upload_sessions: VideoUploadSession[];

  @OneToMany(() => VideoProcessingJob, (job) => job.video)
  processing_jobs: VideoProcessingJob[];
}
