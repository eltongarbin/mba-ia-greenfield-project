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

export const VIDEO_PROCESSING_JOB_STATES = [
  'pending',
  'running',
  'retry_wait',
  'succeeded',
  'failed',
] as const;

export type VideoProcessingJobState =
  (typeof VIDEO_PROCESSING_JOB_STATES)[number];

@Entity('video_processing_jobs')
@Check(
  'CHK_video_processing_jobs_valid_attempts_and_generation',
  '"processing_generation" >= 0 AND "max_attempts" > 0 AND "attempt_count" >= 0 AND "attempt_count" <= "max_attempts"',
)
@Check(
  'CHK_video_processing_jobs_running_lease_consistency',
  '(("state" = \'running\' AND "lease_owner" IS NOT NULL AND "lease_expires_at" IS NOT NULL) OR ("state" <> \'running\' AND "lease_owner" IS NULL AND "lease_expires_at" IS NULL))',
)
@Check(
  'CHK_video_processing_jobs_terminal_finish_consistency',
  '("state" IN (\'succeeded\', \'failed\')) = ("finished_at" IS NOT NULL)',
)
@Check(
  'CHK_video_processing_jobs_started_at_consistency',
  '("attempt_count" > 0) = ("started_at" IS NOT NULL)',
)
@Check(
  'CHK_video_processing_jobs_nonempty_lease_owner',
  '"lease_owner" IS NULL OR length(btrim("lease_owner")) > 0',
)
@Index(
  'UQ_video_processing_jobs_video_generation',
  ['video_id', 'processing_generation'],
  { unique: true },
)
@Index('IDX_video_processing_jobs_eligibility', [
  'state',
  'available_at',
  'lease_expires_at',
])
export class VideoProcessingJob {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  video_id: string;

  @Column({ type: 'integer' })
  processing_generation: number;

  @Column({
    type: 'enum',
    enum: VIDEO_PROCESSING_JOB_STATES,
    enumName: 'video_processing_jobs_state_enum',
    default: 'pending',
  })
  state: VideoProcessingJobState;

  @Column({ type: 'integer', default: 0 })
  attempt_count: number;

  @Column({ type: 'integer', default: 5 })
  max_attempts: number;

  @Column({ type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  available_at: Date;

  @Column({ type: 'varchar', length: 255, nullable: true })
  lease_owner: string | null;

  @Column({ type: 'timestamp', nullable: true })
  lease_expires_at: Date | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  last_error_code: string | null;

  @Column({ type: 'timestamp', nullable: true })
  started_at: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  finished_at: Date | null;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;

  @ManyToOne(() => Video, (video) => video.processing_jobs, {
    nullable: false,
    onDelete: 'RESTRICT',
  })
  @JoinColumn({ name: 'video_id' })
  video: Video;
}
