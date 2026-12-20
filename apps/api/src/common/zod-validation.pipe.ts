import {
  BadRequestException,
  Body,
  Param,
  Query,
  type ArgumentMetadata,
  type PipeTransform,
} from '@nestjs/common';
import { z } from 'zod';

/**
 * Validates a request payload against a Zod schema from @homelab/shared, so
 * the API enforces exactly the contract the dashboard and worker compile
 * against.
 */
export class ZodValidationPipe<T extends z.ZodType> implements PipeTransform {
  constructor(private readonly schema: T) {}

  transform(value: unknown, _metadata: ArgumentMetadata): z.infer<T> {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      throw new BadRequestException({
        message: 'Validation failed',
        issues: z.treeifyError(result.error),
      });
    }
    return result.data;
  }
}

export const ZodBody = <T extends z.ZodType>(schema: T) => Body(new ZodValidationPipe(schema));
export const ZodQuery = <T extends z.ZodType>(schema: T) => Query(new ZodValidationPipe(schema));

/**
 * Validates a route parameter. An id arriving in a URL is the one place a
 * traversal attempt shows up, so checking its shape here turns a malformed one
 * into a 400 with issues instead of an opaque failure further in.
 */
export const ZodParam = <T extends z.ZodType>(name: string, schema: T) =>
  Param(name, new ZodValidationPipe(schema));
