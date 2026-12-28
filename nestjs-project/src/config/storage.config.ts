import { registerAs } from '@nestjs/config';

export default registerAs('storage', () => ({
  endpointInternal:
    process.env.STORAGE_ENDPOINT_INTERNAL ?? 'http://minio:9000',
  endpointPublic:
    process.env.STORAGE_ENDPOINT_PUBLIC ?? 'http://localhost:9000',
  region: process.env.STORAGE_REGION ?? 'us-east-1',
  bucket: process.env.STORAGE_BUCKET ?? 'streamtube-private',
  accessKeyId: process.env.STORAGE_ACCESS_KEY_ID ?? 'streamtube',
  secretAccessKey:
    process.env.STORAGE_SECRET_ACCESS_KEY ?? 'streamtube-development-secret',
  partUrlExpiresSeconds: Number(
    process.env.STORAGE_PART_URL_EXPIRES_SECONDS ?? 900,
  ),
  uploadSessionTtlSeconds: Number(
    process.env.STORAGE_UPLOAD_SESSION_TTL_SECONDS ?? 86400,
  ),
  readUrlExpiresSeconds: Number(
    process.env.STORAGE_READ_URL_EXPIRES_SECONDS ?? 86400,
  ),
}));
