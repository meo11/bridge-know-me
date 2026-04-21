import { plainToInstance, Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Min, validateSync } from 'class-validator';

export class AppConfig {
  @Type(() => Number)
  @IsInt()
  PORT = 3000;

  @IsString()
  NODE_ENV = 'development';

  @IsString()
  @IsOptional()
  LOG_LEVEL = 'log';

  @IsString()
  DATABASE_URL!: string;

  @IsString()
  ANTHROPIC_API_KEY!: string;

  @IsString()
  CHAT_MODEL!: string;

  @IsString()
  EXTRACTION_MODEL!: string;

  @IsString()
  VOYAGE_API_KEY!: string;

  @IsString()
  EMBEDDING_MODEL!: string;

  @Type(() => Number)
  @IsInt()
  @Min(64)
  EMBEDDING_DIMENSIONS!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  SEMANTIC_SEARCH_TOP_K = 5;

  @Type(() => Number)
  @IsInt()
  @Min(10)
  SEMANTIC_SEARCH_TIMEOUT_MS = 200;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  RECENCY_FALLBACK_LIMIT = 10;

  @Type(() => Number)
  @IsInt()
  @Min(1024)
  DOCUMENT_MAX_BYTES = 51200;

  @Type(() => Number)
  @IsInt()
  @Min(100)
  DOCUMENT_CHUNK_SIZE = 500;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  DOCUMENT_CHUNK_OVERLAP = 50;
}

export function validateConfig(raw: Record<string, unknown>): AppConfig {
  const config = plainToInstance(AppConfig, raw, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(config, {
    skipMissingProperties: false,
    forbidUnknownValues: false,
  });
  if (errors.length > 0) {
    throw new Error(
      `Invalid environment configuration:\n${errors
        .map((e) => `  - ${e.property}: ${Object.values(e.constraints ?? {}).join(', ')}`)
        .join('\n')}`,
    );
  }
  return config;
}
