# Ingress and service boundaries

**Production profile.** Only the trusted ingress terminates public TLS. Run the final proxy on the same host as Fastify, bound to a protected loopback connection. A remote gateway needs an authenticated encrypted hop to that proxy. Deny direct access to the application, auth RPC, PostgreSQL, Redis, SMTP and object storage. Deploy separate ingress policies for clients, management and probes. Each zone denies requests by default.

## Route policy

The table is the explicit request allowlist. The [route inventory test](../test/e2e/app-health.e2e-spec.ts) compares it with Fastify's registered operations. All authentication, CSRF, ownership and permission checks still apply in every zone. A parameter such as `:id` consumes exactly one valid segment. Match each method separately. Never open an entire route prefix. Match HEAD to an allowed GET in the same zone and allow CORS OPTIONS only as a preflight for an allowed method and origin.

| Zone | Method | Path |
| --- | --- | --- |
| client | POST | `/api/v1/auth/change-password` |
| client | GET | `/api/v1/auth/csrf` |
| client | POST | `/api/v1/auth/forgot-password` |
| client | POST | `/api/v1/auth/login` |
| client | POST | `/api/v1/auth/logout` |
| client | POST | `/api/v1/auth/logout-all` |
| client | GET | `/api/v1/auth/me` |
| client | POST | `/api/v1/auth/refresh` |
| client | POST | `/api/v1/auth/reset-password` |
| client | POST | `/api/v1/captcha/challenges` |
| client | GET | `/api/v1/captcha/challenges/:id/image` |
| client | POST | `/api/v1/captcha/challenges/:id/verify` |
| client | GET | `/api/v1/file/:fileId` |
| client | GET | `/api/v1/file/:fileId/:versionId` |
| client | GET | `/api/v1/file/public/:fileId` |
| client | GET | `/api/v1/file/public/:fileId/:versionId` |
| client | POST | `/api/v1/file/users/me` |
| client | GET | `/api/v1/notifications` |
| client | DELETE | `/api/v1/notifications/:id` |
| client | PATCH | `/api/v1/notifications/:id/read` |
| client | PATCH | `/api/v1/notifications/read-all` |
| client | GET | `/api/v1/notifications/unread-count` |
| client | GET | `/api/v1/users/me/notification-preferences` |
| client | PUT | `/api/v1/users/me/notification-preferences` |
| client | PATCH | `/api/v1/users/me/theme` |
| management | GET | `/api/v1/admin/access-logs` |
| management | POST | `/api/v1/admin/captcha/configs/:id/activate` |
| management | POST | `/api/v1/admin/captcha/configs/:id/generate-batch` |
| management | POST | `/api/v1/admin/captcha/configs/:id/preview` |
| management | GET | `/api/v1/admin/captcha/metrics` |
| management | GET | `/api/v1/admin/captcha/pools` |
| management | GET | `/api/v1/admin/captcha/templates` |
| management | POST | `/api/v1/admin/captcha/templates` |
| management | GET | `/api/v1/admin/captcha/templates/:id/configs` |
| management | POST | `/api/v1/admin/captcha/templates/:id/configs` |
| management | GET | `/api/v1/admin/dashboard` |
| management | GET | `/api/v1/admin/system-settings` |
| management | PATCH | `/api/v1/admin/system-settings` |
| management | GET | `/api/v1/user-roles` |
| management | POST | `/api/v1/user-roles` |
| management | DELETE | `/api/v1/user-roles/:id` |
| management | GET | `/api/v1/user-roles/:id` |
| management | PATCH | `/api/v1/user-roles/:id` |
| management | GET | `/api/v1/users` |
| management | POST | `/api/v1/users` |
| management | DELETE | `/api/v1/users/:id` |
| management | GET | `/api/v1/users/:id` |
| management | PATCH | `/api/v1/users/:id` |
| management | POST | `/api/v1/users/:id/reset-password` |
| management | POST | `/api/v1/users/:id/unlock` |
| probe | GET | `/api/v1/health` |
| probe | GET | `/api/v1/health/live` |
| probe | GET | `/api/v1/health/ready` |

- Move public profile reads to `GET /api/v1/auth/me` before deployment. The controller for `GET /api/v1/users/:id` continues to allow the owner, ADMIN or MANAGER in the private zone. Revoking a permission checked by PoliciesGuard does not change this direct role check.
- Production rejects enabled Swagger and registers neither documentation nor a wildcard file server for local uploads. Route public files through the listed file controller or a dedicated approved asset service. Do not mount a bucket or local directory at the API root. The test and development profiles retain local documentation.
- Restrict probes to the orchestrator. Readiness requires a serving process and bounded database access. Verify a real mTLS-protected operation before admitting traffic. Probe success alone does not establish RPC or downstream readiness.
- Treat inbound request IDs as untrusted. Preserve the backend-generated `X-Request-Id` on responses. Store any edge correlation ID separately and keep both out of metric labels.
- Require explicit allowed host names and reject ambiguous paths, encoded separators, dot segments, repeated slashes and unsupported methods before rewriting. Verify that path interpretation matches Fastify. Never automatically retry a state-changing request, including after a timeout.
- Strip all inbound Forwarded, X-Forwarded-* and X-Real-IP values. Reconstruct the verified chain at trusted hops. Set `host.trustedProxies` to the actual addresses or narrowly scoped CIDRs of those hops. `false` is for a direct connection and would combine clients behind a proxy. Demonstrate distinct client IPs, rejection of spoofed addresses and inability to reach the backend directly.
- Use exact HTTPS browser origins. Preserve credentials and the signed CSRF proof, including after token rotation. Test `X-Request-Id`, `Retry-After` and the production host-only cookies in the target browser. See [authentication](authentication.md).

## Shared admission limits

Production checks login (10 per 60 seconds) and forgot-password (3 per 900 seconds) once per canonical IP, across replicas sharing `throttle.namespace` and one dedicated Redis primary. Each request counts at the global guard, before CSRF, validation and RPC. The first excess starts a block for one full window. Further denials return 429 and the remaining `Retry-After` in seconds. A timeout or storage failure returns 503 before RPC. An ambiguous admission may consume a slot. Do not retry automatically. Other endpoints retain local limits. Account protections still use PostgreSQL.

Use a separate endpoint, ACL login, verified TLS and a deployment-specific key pattern `~quota:v1:<namespace>:*`. Permit only EVAL, TIME, GET, SET, PTTL and required connection commands including INFO and CLIENT SETINFO. Protect pseudonymous IP keys and disable raw command logging. Keep the primary on noeviction and monitor memory, clocks, errors and failover. Loss of admitted history can weaken enforcement. On known loss, block both routes until the history is restored or a full 900 seconds elapse. Test recovery. Avoid adding a second competing global counter at ingress.

Use separate Redis users for workers, publishers and CAPTCHA. Reserve database 1 of the production broker for queues and database 0 for CAPTCHA hints. Verify SELECT permissions and the exact database after connecting. Restrict key access to the current BullMQ prefix and queue, and to the deployment CAPTCHA prefix, respectively. Test the actual BullMQ scripts, pub/sub channels and blocking commands. Logical database numbers are not a security boundary. Only an authorized operator during the documented legacy cutover can use the separate purge profile with CLIENT LIST, SCAN, owner marker and access to the three old queues.

The process installs a BullMQ client factory for standalone Redis. Each queue socket must acknowledge SELECT before the readiness check can release pending commands to a nonzero database. When upgrading BullMQ or ioredis, repeat the denied-SELECT tests for both worker connections, publisher, purge and reconnect. If the broker refuses selection, repair the ACL and verify the [delivery backlog](data-recovery.md). Never fall back to database zero.

## Outbound services

Use DNS names, verified TLS 1.2 or newer and a private CA bundle when the operating environment requires one. SMTP must use implicit TLS or mandatory STARTTLS. Require the relay to authenticate senders or enforce equivalent private access controls. Verify partial recipient failures and unknown outcomes before opening mail traffic.

Use an HTTPS object storage origin with no path, query or credentials. Verify the actual TLS name, including the bucket hostname in virtual-hosted mode. Keep the bucket private and versioned. Grant only the file operations needed by the deployment. CAPTCHA needs its ownership marker, conditional writes, version listing, reads and deletion of specific versions in its own namespace. The pinned MinIO release checks DeleteObject even when a version is supplied. [MinIO authorization code](https://github.com/minio/minio/blob/RELEASE.2025-09-07T16-13-09Z/cmd/auth-handler.go#L430-L456). Restrict that permission to the owned prefix and test that foreign reads and writes fail. The backend currently streams files and does not issue presigned URLs.

Before opening traffic verify all three zones and the private service network from their actual source locations. Check positive and negative operations, trusted and untrusted hops, direct listener denial, private probes, TLS and both quota outage and recovery. The disposable smoke tests establish library and fixture behavior only.
