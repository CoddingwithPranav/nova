import { Injectable, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service.js';

export interface CreatedApiKey {
  id: string;
  name: string;
  prefix: string;
  /** Shown once, at creation. Only the hash is persisted. */
  key: string;
}

@Injectable()
export class ApiKeysService {
  constructor(private readonly prisma: PrismaService) {}

  async create(userId: string, name: string): Promise<CreatedApiKey> {
    const secret = randomBytes(32).toString('base64url');
    const key = `hl_${secret}`;
    const keyHash = createHash('sha256').update(key).digest('hex');
    const prefix = key.slice(0, 10);

    const record = await this.prisma.client.apiKey.create({
      data: { name, keyHash, prefix, userId },
    });

    return { id: record.id, name: record.name, prefix, key };
  }

  async list(userId: string) {
    return this.prisma.client.apiKey.findMany({
      where: { userId, revokedAt: null },
      select: { id: true, name: true, prefix: true, lastUsedAt: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async revoke(userId: string, id: string): Promise<void> {
    const result = await this.prisma.client.apiKey.updateMany({
      where: { id, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (result.count === 0) throw new NotFoundException(`API key ${id} not found`);
  }
}
