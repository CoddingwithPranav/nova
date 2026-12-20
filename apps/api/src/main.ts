import './load-env.js';
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { toNodeHandler } from 'better-auth/node';
import express from 'express';
import { installPreviewProxy } from './sandboxes/preview-proxy.js';
import { AppModule } from './app.module.js';
import { AUTH, type Auth } from './auth/auth.provider.js';
import { ToolErrorFilter } from './common/tool-error.filter.js';
import { loadConfig } from './config.js';
import { GatewayService } from './gateway/gateway.service.js';
import { installVncBridge } from './gateway/vnc-bridge.js';
import { NovaService } from './nova/nova.service.js';
import { installVoiceSocket } from './nova/voice.gateway.js';
import { PrismaService } from './prisma/prisma.service.js';
import { LabSettingsService } from './settings/lab-settings.service.js';
import { isDemoMode } from '@homelab/shared';
import { createDemoMiddleware, operatorOnlyAuth } from './demo/demo-middleware.js';

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const logger = new Logger('Bootstrap');

  // Better Auth reads the raw request stream, so Nest's body parser is
  // disabled here and re-attached after the auth handler is mounted.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });

  app.enableCors({ origin: config.CORS_ORIGIN, credentials: true });
  app.enableShutdownHooks();

  const auth = app.get<Auth>(AUTH);
  const expressApp = app.getHttpAdapter().getInstance() as express.Express;
  // Public demo: the route policy goes in front of everything — Better Auth,
  // the preview proxy and every Nest guard — so nothing is reachable around it.
  const demo = isDemoMode();
  if (demo) {
    expressApp.use(createDemoMiddleware(auth));
    logger.warn('DEMO_MODE is on: public demo route policy and quotas are enforced');
  }
  expressApp.all('/api/auth/*splat', toNodeHandler(auth));
  // Before the body parsers and outside Nest's guards: a preview is streamed
  // through untouched, and its key — not a session — is its credential.
  // Previews belong to coding sandboxes, which a demo does not run.
  if (!demo) installPreviewProxy(expressApp, app.getHttpServer());

  // The raw body is kept alongside the parsed one because an HMAC signature is
  // computed over the exact bytes the sender signed. Re-serialising the parsed
  // object would reorder keys and change whitespace, and the signature would
  // never verify — so the bytes have to be captured here, at the only point
  // they still exist.
  app.use(
    express.json({
      limit: '10mb',
      verify: (request, _response, buffer) => {
        (request as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
      },
    }),
  );
  app.use(
    express.urlencoded({
      extended: true,
      verify: (request, _response, buffer) => {
        (request as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
      },
    }),
  );
  // No global ValidationPipe: validation is Zod-based via ZodBody/ZodQuery,
  // using the same schemas the dashboard and worker compile against.
  app.useGlobalFilters(new ToolErrorFilter());

  const swaggerConfig = new DocumentBuilder()
    .setTitle('AI Home Lab API')
    .setDescription('Job orchestration, tool registry, artifacts, and system monitoring.')
    .setVersion('0.1.0')
    .addBearerAuth({ type: 'http', scheme: 'bearer' }, 'apiKey')
    .build();
  if (!demo) {
    SwaggerModule.setup('api/docs', app, SwaggerModule.createDocument(app, swaggerConfig), {
      jsonDocumentUrl: 'api/docs-json',
    });
  }

  // Both WebSockets ride on the raw server: Nest sees no upgrades — and so
  // neither would the demo policy. On a demo the VNC bridge (the gateway's
  // live sign-in) answers the operator's session only, and voice is not
  // mounted: it needs the speech services a demo does not run.
  installVncBridge(app.getHttpServer(), demo ? operatorOnlyAuth(auth) : auth, app.get(GatewayService));
  if (!demo) {
    installVoiceSocket(app.getHttpServer(), {
      auth,
      prisma: app.get(PrismaService),
      nova: app.get(NovaService),
      labSettings: app.get(LabSettingsService),
    });
  }

  await app.listen(config.API_PORT);
  logger.log(`API listening on http://localhost:${config.API_PORT}`);
  logger.log(`OpenAPI docs at http://localhost:${config.API_PORT}/api/docs`);
}

bootstrap().catch((error: unknown) => {
  console.error('Failed to start API:', error);
  process.exit(1);
});
