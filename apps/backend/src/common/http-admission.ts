import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RuntimeLifecycle } from '@libs/common/runtime-lifecycle';

const live = (request: FastifyRequest) =>
  (request.method === 'GET' || request.method === 'HEAD') && request.routeOptions.url === '/api/v1/health/live';

function unavailable(request: FastifyRequest, reply: FastifyReply) {
  return reply
    .header('Connection', 'close')
    .code(503)
    .send({
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Service unavailable',
        details: { messageKey: 'common.server.unavailable' },
        request_id: request.id,
      },
    });
}

/** An abandoned HTTP response does not imply the underlying handler has returned. */
export function installAdmission(app: NestFastifyApplication, owner: RuntimeLifecycle) {
  const fastify = app.getHttpAdapter().getInstance();
  const sockets = new Set<import('node:net').Socket>();
  fastify.server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const interrupt = () => {
    for (const socket of sockets) socket.destroy();
  };
  owner.signal.addEventListener('abort', interrupt, { once: true });
  owner.onForce(interrupt);
  fastify.addHook('onRequest', async (request, reply) => {
    if (live(request)) return;
    if (!owner.accepting) return unavailable(request, reply);
    void owner.track(
      'response',
      () =>
        new Promise<void>((resolve) => {
          function done() {
            reply.raw.off('finish', done);
            reply.raw.off('close', done);
            resolve();
          }
          reply.raw.once('finish', done);
          reply.raw.once('close', done);
          if (reply.raw.destroyed || reply.raw.writableFinished) done();
        }),
    );
  });
  fastify.addHook('onRoute', (route) => {
    // Nest's controlled API routes return promises. Leave plugin handlers
    // (including synchronous callback-style static routes) unchanged.
    if (!route.url.startsWith('/api/v1/') && !route.url.startsWith('/internal/v1/')) return;
    const handler = route.handler;
    route.handler = function (request, reply) {
      if (live(request)) return handler.call(this, request, reply);
      if (!owner.accepting) return unavailable(request, reply);
      return owner.track('http', async () => handler.call(this, request, reply));
    };
  });
}
