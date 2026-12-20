import { Global, Module } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { ApiKeysController } from './api-keys.controller.js';
import { AuthConfigController } from './auth-config.controller.js';
import { ApiKeysService } from './api-keys.service.js';
import { AUTH, createAuth } from './auth.provider.js';

@Global()
@Module({
  controllers: [ApiKeysController, AuthConfigController],
  providers: [
    ApiKeysService,
    {
      provide: AUTH,
      inject: [PrismaService],
      useFactory: (prisma: PrismaService) => createAuth(prisma.client),
    },
  ],
  exports: [AUTH, ApiKeysService],
})
export class AuthModule {}
