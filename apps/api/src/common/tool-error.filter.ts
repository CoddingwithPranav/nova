import {
  ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ToolInputError } from '@homelab/tool-sdk';
import type { Response } from 'express';

/**
 * Turns a tool's own input-schema rejection into a 400 with field-level
 * issues, instead of a 500. Job submission validates twice — once against the
 * API DTO, once against the target tool's schema — and this covers the second.
 */
@Catch(ToolInputError)
export class ToolErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(ToolErrorFilter.name);

  catch(exception: ToolInputError, host: ArgumentsHost): void {
    this.logger.debug(exception.message);
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(HttpStatus.BAD_REQUEST)
      .json({
        statusCode: HttpStatus.BAD_REQUEST,
        message: exception.message,
        issues: exception.issues,
      });
  }
}
