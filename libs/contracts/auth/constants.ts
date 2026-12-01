import { join } from 'node:path';

export const AUTH_PACKAGE_NAME = 'auth';
export const AUTH_SERVICE_NAME = 'AuthService';

/** DI token apps/backend registers its `ClientGrpc` under. */
export const AUTH_GRPC_CLIENT = 'AUTH_GRPC_CLIENT';

/**
 * Nest copies this runtime asset next to the compiled contract. The same relative
 * location works in source and in each application's dist tree, independently of cwd.
 */
export function resolveAuthProtoPath(): string {
  return join(__dirname, 'auth.proto');
}
export const AUTH_RPC_METADATA_KEY = 'x-auth-service-key';
