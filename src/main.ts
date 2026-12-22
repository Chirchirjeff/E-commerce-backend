import * as dotenv from 'dotenv';
import { join } from 'path';

// Resolve this repository's .env rather than relying on the directory from
// which Nest happened to be started (for example, a workspace root in an IDE).
dotenv.config({ path: join(__dirname, '..', '.env') });

import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe, Logger, LogLevel } from '@nestjs/common';
import { GlobalExceptionFilter } from './global-exception.filter';
import { LoggingInterceptor } from './logging.interceptor';

async function bootstrap() {
  const logLevels: LogLevel[] =
    process.env.NODE_ENV === 'production'
      ? ['error', 'warn', 'log']
      : ['log', 'error', 'warn', 'debug'];

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: logLevels,
  });

  const logger = new Logger('Bootstrap');

  app.set('trust proxy', true);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  // Global exception filter for all errors
  app.useGlobalFilters(new GlobalExceptionFilter());

  // Global logging interceptor for all requests
  app.useGlobalInterceptors(new LoggingInterceptor());

  // Do not advertise the framework.
  app.disable('x-powered-by');

  // Baseline security headers for every response. This is a JSON API, so the
  // set is small; no dependency (helmet) is needed for it.
  // Note: there is deliberately no `Access-Control-Allow-Origin: *` here any
  // more. Cross-origin access is decided only by the allow-list below.
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Static assets no longer served locally — files are uploaded to Cloudinary

  // Build allowed origins list from environment variable (comma-separated)
  // e.g. ALLOWED_ORIGINS=https://admin.yourdomain.com,https://yourdomain.com,https://seller.yourdomain.com
  const productionOrigins = (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.enableCors({
    origin:
      process.env.NODE_ENV === 'production'
        ? (origin, callback) => {
            // Allow server-to-server requests (no origin) and listed domains
            if (!origin || productionOrigins.includes(origin)) {
              return callback(null, true);
            }
            callback(new Error(`CORS: origin ${origin} not allowed`), false);
          }
        : (origin, callback) => {
            if (!origin) return callback(null, true);

            const allowedDevOrigin =
              /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ||
              /^https?:\/\/192\.168\.\d+\.\d+(:\d+)?$/.test(origin) ||
              /^https?:\/\/10\.\d+\.\d+\.\d+(:\d+)?$/.test(origin) ||
              /^https?:\/\/172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+(:\d+)?$/.test(
                origin,
              ) ||
              // Allow ngrok tunnels for local development
              /^https:\/\/[a-z0-9-]+\.ngrok(-free)?\.app$/.test(origin) ||
              /^https:\/\/[a-z0-9-]+\.ngrok-free\.dev$/.test(origin);

            callback(null, allowedDevOrigin);
          },
    credentials: true,
  });

  const port = Number(process.env.PORT ?? 4000);
  await app.listen(port, '0.0.0.0');

  logger.log(`🚀 Server running on http://localhost:${port}`);
  logger.log(`📝 Environment: ${process.env.NODE_ENV || 'development'}`);
  logger.log(`🔍 Request logging: ENABLED`);
  logger.log(`🛡️  Global exception filter: ENABLED`);
}

void bootstrap();
