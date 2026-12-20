import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/client/client.js';

export interface PrismaFactoryOptions {
  connectionString?: string;
  log?: boolean;
}

/**
 * Prisma 7 requires a driver adapter — the connection string is supplied here
 * at runtime rather than in schema.prisma.
 */
export function createPrismaClient(options: PrismaFactoryOptions = {}): PrismaClient {
  const connectionString = options.connectionString ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set — cannot create a Prisma client.');
  }

  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({
    adapter,
    log: options.log ? ['query', 'warn', 'error'] : ['warn', 'error'],
  });
}
