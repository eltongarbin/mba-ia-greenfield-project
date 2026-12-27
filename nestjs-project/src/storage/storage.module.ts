import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { S3ObjectStorageService } from './s3-object-storage.service';

@Module({
  imports: [ConfigModule],
  providers: [S3ObjectStorageService],
  exports: [S3ObjectStorageService],
})
export class StorageModule {}
