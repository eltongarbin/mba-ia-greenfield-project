import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Video } from './video.entity';

export const VIDEO_UPLOAD_SESSION_STATES = [
  'active',
  'completing',
  'completed',
  'aborted',
  'expired',
  'failed',
] as const;

export type VideoUploadSessionState =
  (typeof VIDEO_UPLOAD_SESSION_STATES)[number];

@Entity('video_upload_sessions')
@Check(
  'CHK_video_upload_sessions_positive_multipart_values',
  '"expected_size_bytes" > 0 AND "part_size_bytes" > 0 AND "part_count" > 0',
)
@Check(
  'CHK_video_upload_sessions_completed_at_consistency',
  '("state" = \'completed\') = ("completed_at" IS NOT NULL)',
)
@Check(
  'CHK_video_upload_sessions_storage_coordinates_valid',
  'length(btrim("storage_upload_id")) > 0 AND length(btrim("source_bucket")) > 0 AND length(btrim("source_key")) > 0',
)
@Index('IDX_video_upload_sessions_video_id', ['video_id'])
@Index('IDX_video_upload_sessions_state_expires_at', ['state', 'expires_at'])
@Index('UQ_video_upload_sessions_active_video', ['video_id'], {
  unique: true,
  where: "\"state\" IN ('active', 'completing')",
})
export class VideoUploadSession {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  video_id: string;

  @Column({ type: 'varchar', length: 1024, select: false })
  storage_upload_id: string;

  @Column({ type: 'varchar', length: 255, select: false })
  source_bucket: string;

  @Column({ type: 'varchar', length: 1024, select: false })
  source_key: string;

  @Column({ type: 'bigint' })
  expected_size_bytes: string;

  @Column({ type: 'bigint' })
  part_size_bytes: string;

  @Column({ type: 'integer' })
  part_count: number;

  @Column({
    type: 'enum',
    enum: VIDEO_UPLOAD_SESSION_STATES,
    enumName: 'video_upload_sessions_state_enum',
    default: 'active',
  })
  state: VideoUploadSessionState;

  @Column({ type: 'timestamp' })
  expires_at: Date;

  @Column({ type: 'timestamp', nullable: true })
  completed_at: Date | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;

  @ManyToOne(() => Video, (video) => video.upload_sessions, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn({ name: 'video_id' })
  video: Video;
}
