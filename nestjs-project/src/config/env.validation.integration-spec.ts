import * as Joi from 'joi';
import {
  envValidationSchema,
  workerEnvValidationSchema,
} from './env.validation';

const requiredEnv = {
  DB_USERNAME: 'user',
  DB_PASSWORD: 'pass',
  DB_NAME: 'db',
  JWT_SECRET: 'secret',
  JWT_REFRESH_SECRET: 'refresh-secret',
};

interface EnvValidationResult {
  value: Record<string, unknown>;
  error?: Joi.ValidationError;
}

const validate = (env: Record<string, string>): EnvValidationResult => {
  const result = envValidationSchema.validate(
    { ...requiredEnv, ...env },
    { allowUnknown: true, abortEarly: false },
  );
  return {
    value: result.value as Record<string, unknown>,
    error: result.error,
  };
};

const validateWorker = (
  env: Record<string, string | undefined>,
): EnvValidationResult => {
  const result = workerEnvValidationSchema.validate(
    { DB_USERNAME: 'user', DB_PASSWORD: 'pass', DB_NAME: 'db', ...env },
    { allowUnknown: true, abortEarly: false },
  );
  return {
    value: result.value as Record<string, unknown>,
    error: result.error,
  };
};

describe('envValidationSchema — SWAGGER_ENABLED', () => {
  it('should reject SWAGGER_ENABLED with an invalid value', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'invalid' });
    expect(error).toBeDefined();
    expect(error!.message).toContain('SWAGGER_ENABLED');
  });

  it('should accept SWAGGER_ENABLED=true', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'true' });
    expect(error).toBeUndefined();
  });

  it('should accept SWAGGER_ENABLED=false', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'false' });
    expect(error).toBeUndefined();
  });

  it('should apply default false when SWAGGER_ENABLED is not set', () => {
    const { value, error } = validate({});
    expect(error).toBeUndefined();
    expect(value.SWAGGER_ENABLED).toBe('false');
  });
});

describe('workerEnvValidationSchema', () => {
  it('allows missing JWT secrets but still requires database settings', () => {
    expect(validateWorker({}).error).toBeUndefined();
    expect(validateWorker({ DB_USERNAME: undefined }).error).toBeDefined();
  });
});

describe('envValidationSchema — storage settings', () => {
  it('should apply non-production storage defaults', () => {
    const { value, error } = validate({});

    expect(error).toBeUndefined();
    expect(value).toMatchObject({
      STORAGE_ENDPOINT_INTERNAL: 'http://minio:9000',
      STORAGE_ENDPOINT_PUBLIC: 'http://localhost:9000',
      STORAGE_BUCKET: 'streamtube-private',
      STORAGE_ACCESS_KEY_ID: 'streamtube',
      STORAGE_SECRET_ACCESS_KEY: 'streamtube-development-secret',
      STORAGE_READ_URL_EXPIRES_SECONDS: 86400,
    });
  });

  it('should require all storage settings in production', () => {
    const { error } = validate({ NODE_ENV: 'production' });
    const missingFields = error?.details.map((detail) => detail.path[0]);

    expect(missingFields).toEqual(
      expect.arrayContaining([
        'STORAGE_ENDPOINT_INTERNAL',
        'STORAGE_ENDPOINT_PUBLIC',
        'STORAGE_BUCKET',
        'STORAGE_ACCESS_KEY_ID',
        'STORAGE_SECRET_ACCESS_KEY',
      ]),
    );
  });
});
