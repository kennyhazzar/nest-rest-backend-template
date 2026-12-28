import { correlationId, isRoute, requestMethod } from '@libs/observability/events';

const requests = new WeakMap<object, string>();
export function rememberRequest(response: object, id: string) {
  requests.set(response, id);
}

export function serverRequestId(response: object) {
  return correlationId(requests.get(response));
}

/** The local Pino middleware runs before routing. Neither raw paths nor IPs belong in its bindings. */
export function summarizeHttpLogRequest(request: { id?: unknown; method?: unknown; routeOptions?: { url?: unknown } }) {
  const route = request.routeOptions?.url;
  return {
    id: correlationId(request.id),
    method: requestMethod(typeof request.method === 'string' ? request.method : 'OTHER'),
    route: isRoute(route) ? route : 'unmatched',
  };
}
