import type { FastifyReply, FastifyRequest } from 'fastify';
import { rememberRequest } from '@/common/http-log-summary';
import { recordEvent } from '@libs/observability/logger';
import { elapsedMs, isRoute, requestMethod, type Outcome } from '@libs/observability/events';

/** Start before guards and parsers. Finish exactly once even when the response is abandoned. */
export function observeHttp(request: FastifyRequest, reply: FastifyReply) {
  const started = performance.now();
  const route = request.routeOptions?.url;
  const response = reply.raw;
  rememberRequest(response, request.id);
  reply.header('X-Request-Id', request.id);
  let emitted = false;
  const complete = (early?: Outcome) => {
    if (emitted) return;
    emitted = true;
    response.off('finish', finish);
    response.off('close', abort);
    response.off('timeout', timeout);
    request.raw.off('aborted', abort);
    const status = early === 'cancelled' ? 499 : early === 'deadline' ? 504 : response.statusCode;
    const outcome =
      early ??
      (status === 429
        ? 'quota_blocked'
        : status === 503
          ? 'transport_unavailable'
          : status >= 500
            ? 'internal'
            : status >= 400
              ? 'denied'
              : 'success');
    recordEvent({
      event: 'http_complete',
      code: 'HTTP_COMPLETE',
      request_id: request.id,
      method: requestMethod(request.method),
      route: isRoute(route) ? route : 'unmatched',
      status,
      outcome,
      duration_ms: elapsedMs(started),
    });
  };
  const finish = () => complete();
  const abort = () => complete('cancelled');
  const timeout = () => complete('deadline');
  response.once('finish', finish);
  response.once('close', abort);
  response.once('timeout', timeout);
  request.raw.once('aborted', abort);
}
