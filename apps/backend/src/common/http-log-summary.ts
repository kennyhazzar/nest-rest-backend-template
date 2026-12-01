/** Keep recovery query strings and request headers out of structured HTTP log bindings. */
export function httpLogPath(url: unknown): string | undefined {
  return typeof url === 'string' ? url.split(/[?#]/, 1)[0] : undefined;
}

export function summarizeHttpLogRequest(request: {
  id?: unknown;
  method?: unknown;
  url?: unknown;
  remoteAddress?: unknown;
  remotePort?: unknown;
}) {
  return {
    id: request.id,
    method: request.method,
    url: httpLogPath(request.url),
    remoteAddress: request.remoteAddress,
    remotePort: request.remotePort,
  };
}
