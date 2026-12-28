import { FastifyReply, FastifyRequest } from 'fastify';
import { BaseExceptionFilter } from '@nestjs/core';
import { Catch, ArgumentsHost, HttpException, HttpServer, HttpStatus } from '@nestjs/common';
import { isInstant } from '@libs/observability/events';
import { I18nService } from '@/i18n';
import { validationDetails } from '@/i18n/validation-exception.factory';

@Catch()
export class AllExceptionFilter extends BaseExceptionFilter<HttpException> {
  constructor(
    applicationRef: HttpServer,
    private readonly i18n?: I18nService,
  ) {
    super(applicationRef);
  }

  catch(exception: HttpException | Error, host: ArgumentsHost) {
    let status = HttpStatus.INTERNAL_SERVER_ERROR;

    const ctx = host.switchToHttp();
    const response = ctx.getResponse<FastifyReply>();
    const request = ctx.getRequest<FastifyRequest>();
    if (response.raw?.destroyed || response.raw?.writableEnded) return;

    // Detect pg/Drizzle database errors BEFORE reading exception.message
    // to prevent leaking table names, constraint names, and column data.
    const dbErrorResult = this.parseDatabaseError(exception);

    if (exception instanceof HttpException && typeof exception.getStatus === 'function') {
      try {
        status = exception.getStatus();
      } catch {
        status = HttpStatus.INTERNAL_SERVER_ERROR;
      }
    } else if (dbErrorResult) {
      status = dbErrorResult.status;
    }

    const exceptionResponse = exception instanceof HttpException ? exception.getResponse() : undefined;
    const source =
      typeof exceptionResponse === 'string'
        ? exceptionResponse
        : exceptionResponse && 'message' in exceptionResponse
          ? exceptionResponse.message
          : undefined;
    const errors = validationDetails(exception);
    const fallback: Record<number, string> = {
      401: 'common.auth.unauthorized',
      403: 'common.auth.forbidden',
      404: 'common.route.notFound',
      503: 'common.server.unavailable',
    };
    const messageKey =
      errors?.[0]?.message ??
      dbErrorResult?.safeMessage ??
      (this.i18n?.hasTranslation(source)
        ? source
        : (fallback[status] ??
          (status >= HttpStatus.INTERNAL_SERVER_ERROR ? 'common.server.internal' : 'common.request.bad')));
    const message = this.i18n?.translateString(messageKey, request?.language, errors?.[0]?.args) ?? messageKey;
    const details: Record<string, unknown> = { messageKey };
    if (errors?.length) details.errors = errors;
    if (exceptionResponse && typeof exceptionResponse === 'object') {
      if ('requiresCaptcha' in exceptionResponse && typeof exceptionResponse.requiresCaptcha === 'boolean')
        details.requiresCaptcha = exceptionResponse.requiresCaptcha;
      if ('lockedUntil' in exceptionResponse && isInstant(exceptionResponse.lockedUntil))
        details.lockedUntil = exceptionResponse.lockedUntil;
    }
    response
      .status(status)
      .send({
        error: {
          code: this.getErrorCode(exception, status),
          message,
          details,
          request_id: request?.id ?? null,
        },
      })
      .raw?.uncork();
  }

  private getErrorCode(exception: HttpException | Error, status: HttpStatus): string {
    const name = exception?.constructor?.name ?? '';

    const nameMap: Record<string, string> = {
      NotFoundException: 'NOT_FOUND',
      UnauthorizedException: 'UNAUTHORIZED',
      ForbiddenException: 'FORBIDDEN',
      BadRequestException: 'BAD_REQUEST',
      ConflictException: 'CONFLICT',
      ThrottlerException: 'TOO_MANY_REQUESTS',
      UnprocessableEntityException: 'UNPROCESSABLE_ENTITY',
      InternalServerErrorException: 'INTERNAL_SERVER_ERROR',
      ServiceUnavailableException: 'SERVICE_UNAVAILABLE',
    };

    if (nameMap[name]) return nameMap[name];

    const statusMap: Record<number, string> = {
      [HttpStatus.BAD_REQUEST]: 'BAD_REQUEST',
      [HttpStatus.UNAUTHORIZED]: 'UNAUTHORIZED',
      [HttpStatus.FORBIDDEN]: 'FORBIDDEN',
      [HttpStatus.NOT_FOUND]: 'NOT_FOUND',
      [HttpStatus.CONFLICT]: 'CONFLICT',
      [HttpStatus.UNPROCESSABLE_ENTITY]: 'UNPROCESSABLE_ENTITY',
      [HttpStatus.TOO_MANY_REQUESTS]: 'TOO_MANY_REQUESTS',
      [HttpStatus.INTERNAL_SERVER_ERROR]: 'INTERNAL_SERVER_ERROR',
      [HttpStatus.SERVICE_UNAVAILABLE]: 'SERVICE_UNAVAILABLE',
    };

    return statusMap[status] ?? 'INTERNAL_SERVER_ERROR';
  }

  /**
   * Detects pg/Drizzle database errors and maps them to safe HTTP responses.
   *
   * Drizzle ORM wraps pg errors as: "Failed query: {full_sql}\nparams: {values}"
   * — this leaks schema structure AND parameter values (user data).
   * We must intercept ALL such errors before they reach the client.
   *
   * SQL/parameters are never written to the HTTP error log.
   */
  private parseDatabaseError(exception: unknown): { status: HttpStatus; safeMessage: string } | null {
    if (!(exception instanceof Error)) return null;

    // Drizzle ORM error: message always starts with "Failed query:"
    // This is the primary detection — catches all Drizzle-wrapped pg errors.
    if (exception.message.startsWith('Failed query:')) {
      // Try to extract pg error code from .cause for specific HTTP semantics
      const pgCode = (exception as unknown as { cause?: { code?: unknown } }).cause?.code;
      if (typeof pgCode === 'string') {
        return this.mapPgCode(pgCode);
      }
      // Unknown Drizzle error — safe fallback
      return { status: HttpStatus.INTERNAL_SERVER_ERROR, safeMessage: 'common.server.internal' };
    }

    // Raw pg.DatabaseError (no Drizzle wrapper) — code is on the exception itself
    const rawCode = (exception as unknown as { code?: unknown }).code;
    if (typeof rawCode === 'string' && /^[0-9A-Z]{5}$/.test(rawCode)) {
      return this.mapPgCode(rawCode);
    }

    return null;
  }

  private mapPgCode(code: string): { status: HttpStatus; safeMessage: string } {
    // Class 23 — Integrity Constraint Violation
    if (code === '23505') return { status: HttpStatus.CONFLICT, safeMessage: 'common.db.uniqueViolation' };
    if (code === '23503') return { status: HttpStatus.BAD_REQUEST, safeMessage: 'common.db.foreignKeyViolation' };
    if (code === '23502') return { status: HttpStatus.BAD_REQUEST, safeMessage: 'common.db.notNullViolation' };
    if (code.startsWith('23')) return { status: HttpStatus.BAD_REQUEST, safeMessage: 'common.db.constraintViolation' };
    // Class 22 — Data Exception
    if (code.startsWith('22')) return { status: HttpStatus.BAD_REQUEST, safeMessage: 'common.db.dataError' };
    // Class 08 — Connection Exception
    if (code.startsWith('08'))
      return { status: HttpStatus.SERVICE_UNAVAILABLE, safeMessage: 'common.server.unavailable' };
    return { status: HttpStatus.INTERNAL_SERVER_ERROR, safeMessage: 'common.server.internal' };
  }
}
