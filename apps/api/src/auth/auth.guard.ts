import {
  CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { fromNodeHeaders } from 'better-auth/node';
import type { Request } from 'express';
import { PrismaService } from '../prisma/prisma.service.js';
import { resolveApiKeyUser } from './api-key-auth.js';
import { AUTH, type Auth } from './auth.provider.js';
import { IS_INTERNAL_KEY, internalTokenOf, matchesInternalToken } from './internal-token.js';
import { IS_PUBLIC_KEY } from './public.decorator.js';

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  via: 'session' | 'api-key' | 'internal';
}

declare module 'express' {
  interface Request {
    user?: AuthenticatedUser;
  }
}

/**
 * Accepts either a Better Auth session cookie (the dashboard) or an
 * `Authorization: Bearer <api key>` header (CLI and scripts) — and, on a route
 * marked `@Internal()`, the token the worker shares with the API.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
    @Inject(AUTH) private readonly auth: Auth,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<Request>();

    const isInternal = this.reflector.getAllAndOverride<boolean>(IS_INTERNAL_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isInternal && matchesInternalToken(request.headers.authorization, internalTokenOf(process.env))) {
      request.user = { id: 'internal', email: '', name: 'Worker', via: 'internal' };
      return true;
    }

    const apiKeyUser = await resolveApiKeyUser(this.prisma, request.headers.authorization);
    if (apiKeyUser) {
      request.user = apiKeyUser;
      return true;
    }

    const session = await this.auth.api.getSession({
      headers: fromNodeHeaders(request.headers),
    });
    if (!session?.user) {
      throw new UnauthorizedException('Authentication required');
    }

    request.user = {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name,
      via: 'session',
    };
    return true;
  }
}
