import { ServiceUnavailableException } from '@nestjs/common';
import { serverRequestId } from '@/common/http-log-summary';
import type { FastifyReply } from 'fastify';
import type { AuthCallContext } from '../../domain/services/auth-gateway.port';

/** A completed POST can still be abandoned while the response is pending. */
export async function withAuthCall<T>(
  response: Pick<FastifyReply['raw'], 'once' | 'off' | 'destroyed' | 'writableFinished'>,
  deadlineMs: number,
  operation: (context: AuthCallContext) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const closed = () => {
    if (!response.writableFinished) controller.abort();
  };
  response.once('close', closed);
  try {
    if (response.destroyed || response.writableFinished)
      throw new ServiceUnavailableException('user.auth.dependencyUnavailable');
    const result = await operation({
      signal: controller.signal,
      deadlineEpochMs: Date.now() + deadlineMs,
      requestId: serverRequestId(response),
    });
    if (controller.signal.aborted || response.destroyed)
      throw new ServiceUnavailableException('user.auth.dependencyUnavailable');
    return result;
  } finally {
    response.off('close', closed);
  }
}
