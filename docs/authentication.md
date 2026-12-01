# Authentication and session contract

Backend owns REST, cookie/CSRF presentation and feature authorization. Auth-service owns password verification, token issuance and authentication state transitions. PostgreSQL owns account, session, credential epoch and permission state. Redis remains a cache/queue/CAPTCHA-pool dependency and cannot make an old credential current.

## Client transport

| Mode | Access input | Refresh input | Response |
| --- | --- | --- | --- |
| `COOKIES_ONLY` | Configured access cookie | Configured refresh cookie | HttpOnly auth cookies, no access/refresh JSON fields |
| `RESPONSE_ONLY` | `Authorization: Bearer …` | Explicit body token | JSON tokens, no auth cookies |
| `HYBRID` browser | Cookie, optionally identical bearer | Cookie, optionally identical body value | Cookies and JSON tokens |
| `HYBRID` native | Bearer; login selects `X-Auth-Transport: bearer` | Explicit body token without ambient auth cookies | JSON tokens, no auth cookies |

Different header/cookie or body/cookie credentials are rejected. Adding an Authorization header cannot exempt a cookie request from CSRF. The native login selector is rejected when ambient auth cookies are present. RESPONSE_ONLY never falls back to browser auth cookies.

Browser sequence:

1. `GET /api/v1/auth/csrf`, retaining its host-only cookies and returned CSRF proof. The response is `no-store`.
2. `POST /api/v1/auth/login` with the proof in `X-CSRF-Token` and the bootstrap cookies. Successful login replaces the preauth context.
3. Use the current proof for cookie-authenticated unsafe methods. After refresh, retain replacement cookies/proof. Bootstrap can recover the session-bound proof after page reload even when the access token expired.
4. `POST /api/v1/auth/logout` revokes the refresh credential's session and clears cookies. `POST /api/v1/auth/logout-all` requires current access authentication and revokes all account sessions.

Cookie-authenticated unsafe operations require matching cookie/header proof **and** a valid HMAC binding. Exact configured Origin/Referer checks supplement that proof; CORS is not the security boundary. A trusted frontend may be a different origin only when explicitly configured. Same-site sibling origins receive no automatic trust. Browser metadata does not replace proof validation. Requests without browser metadata still follow the same credential/proof rules.

Anonymous forgot/reset and CAPTCHA operations do not inherently use ambient credentials. They do not need an invented CSRF pair when no ambient auth cookies participate; supplied untrusted origins still fail. Login that establishes browser cookies needs the preauth bootstrap. A native bearer client with no ambient cookie credentials has no CSRF-cookie requirement.

Logout clears browser cookies in the admitted lifecycle path even when a refresh credential is missing, invalid or an RPC fails. A local clear does not prove server revocation: dependency/revocation failures remain failures. Rejected CSRF/origin requests must not clear someone else's session. Clients must discard local tokens after password change/reset or logout-all; server state already invalidates their old epoch.

## Authoritative state and concurrency

Access JWTs contain `sid`, `tv` and `typ=access`. Refresh JWTs use a separate signing secret/algorithm and `typ=refresh`. Each security decision verifies signature/expiry/claims and current active session, user and nondeleted role. PostgreSQL failure fails closed. Stale Redis/profile/ability entries cannot restore privilege.

The authorization boundary is the authoritative read. A request admitted before a revocation commit may finish; this mechanism does not cancel already running business operations. A new check after completed revocation must reject the old credential. Current role permissions are resolved at each permission decision.

Service and database clocks must be synchronized; JWT/cookie deadlines use integer epoch seconds and PostgreSQL stores timezone-aware timestamps. This is not a distributed clock-skew correction system. Login throttling remains the existing per-process ingress policy; deployments must size Argon2 capacity, configure trusted proxies and apply measured ingress limits. Public login lock/CAPTCHA feedback can reveal account state; uniform forgot-password business responses do not establish global account-enumeration or timing indistinguishability.

| Transition | Effect |
| --- | --- |
| Logout | Revoke one stable session/family and its access validity |
| Logout-all | Advance user epoch and revoke all sessions |
| Password reset/change | Atomically change password, consume/invalidate recovery state, advance epoch and revoke all sessions |
| User role/block/verification security change | Advance epoch with the authoritative change; old credentials fail |
| User deletion | Deleted account cannot authorize or establish a session |
| Role type change/deletion, permission change | Current DB role/permissions govern subsequent checks |

Short transactions lock user before session and token/proof rows. Password verify/hash runs outside the transaction; the final transition revalidates the exact credential snapshot, epoch and account state. A late rehash cannot replace a newer password. Mail/network calls do not hold those locks.

Refresh consumes its predecessor and inserts one successor in a single transaction. Tokens are returned after commit. Known consumed-token reuse commits revocation of that family and rejects the request; it never revokes unrelated sessions. There is no replay grace period. Two tabs refreshing concurrently, or retrying after an unknown network outcome, can invalidate the winning family. Clients need a shared single-flight refresh policy and must sign in again when state is uncertain. Rotation does not extend the session past its absolute configured refresh lifetime.

Expected denials can have committed security effects: invalid passwords increment counters and consume required CAPTCHA proof; replay revokes a family. Unexpected persistence errors roll back the entire transition. Do not throw an expected denial inside the transaction before these effects commit.

## Lockout, CAPTCHA and recovery

The failed-login window is fixed at 15 minutes. CAPTCHA becomes mandatory at 3 failures; at 5 failures the account locks for 30 minutes. Repeated attempts during a lock do not extend it. Only a committed unlocked-to-locked transition schedules its notification. A successful current credential decision resets bookkeeping according to serialized ordering.

Challenge verification locks current pending state and atomically checks expiration/attempt bounds, records one attempt and applies one terminal/asset transition. Success produces an expiring opaque proof. Its digest is bound to the exact account email identity and LOGIN purpose; auth-service consumes it inside the final protected login transaction. It is not a trusted REST boolean. A proof covers one credential attempt, including an incorrect password. Unexpected DB failure rolls back consumption. Email identity is case-sensitive as in the existing database; this release does not merge or normalize existing accounts.

Recovery secrets use Node crypto and digest storage. Reset consumption, credential change and revocation commit together. Forgot-password responds uniformly for missing/ineligible accounts and mail enqueue failure; this does not promise constant response timing or durable delivery. Queue/mail persistence still contains recovery URLs needed for delivery. Digest storage in auth tables does not remove that residual exposure; access control, retention, transactional outbox and delivery recovery remain separate work.

Magic-link request-side code remains dormant. There is no registered public request/consume endpoint or login RPC; do not treat its table/template as an available authentication method. Administrative account creation still performs its existing backend hash; the interactive login/change/reset credential work remains in auth-service.

## Configuration and upgrade

This changes authentication contracts and requires a coordinated deployment.

- Use `jwt.access.jwtAlgorithm` and `jwt.refresh.jwtAlgorithm`; token duration strings are normalized to integer seconds. Legacy misleading algorithm keys fail validation.
- Cookie limits are `maxAgeSeconds`, never the old millisecond `maxAge`. Actual Max-Age/Expires cannot exceed JWT/session expiry. Setting/replacement/clearing uses explicit root path and host-only scope. Custom names are read consistently.
- Browser modes require CSRF. Production requires HTTPS trusted origins, Secure `__Host-` cookies, `Path=/`, no Domain and protected HttpOnly access/refresh/seed cookies. Development insecure loopback cookies have weaker sibling-cookie-injection assumptions and must not be used as production settings.
- Configure exact `auth.trustedOrigins`; set `host.trustedProxies` to `false` or explicit trusted IP/CIDR entries. Never trust arbitrary X-Real-IP or all proxies by default.
- Supply independent strong `AUTH_RPC_SECRET` and `CAPTCHA_HASH_PEPPER` values to both apps, corresponding to `grpc.authService.sharedSecret` and `captcha.hashPepper`. RPC callers send the shared caller credential in metadata; direct unauthenticated RPCs fail. Private network/TLS protection is still required: metadata on plaintext gRPC does not provide transport confidentiality.
- RPC fields are appended, not renumbered. Old clients cannot silently continue without the new caller credential/session/proof contract; deploy backend/auth-service together.

Migration `0001_auth_sessions` preserves legacy row identities and converts raw refresh/reset/dormant magic values to SHA256 digests with PostgreSQL's built-in SHA256. Legacy refresh rows receive already revoked session rows; user epochs advance once, and old reset/magic records are marked used. **All existing sessions must sign in again; old reset links must be requested again.** SID-less access tokens cannot be mapped safely to one device's revocation identity. This is explicit invalidation, not silent row deletion.

Preserve an existing strong CAPTCHA pepper when upgrading. Replacing the old development fallback, or rotating a pepper, invalidates the answer hashes of precomputed assets. Before reopening browser login, plan controlled archival/regeneration of the affected pool with the new pepper; this migration does not silently clear Redis/assets or repair pool versions. Existing challenges without the new exact subject binding must be recreated and fail closed. Pool recovery/version coordination remains separate work; a fresh installation has no legacy pool to migrate.

The migration fails closed before mutation if duplicate legacy refresh secrets prevent its unique-digest constraint. Resolve duplicate history through an operator-reviewed plan; no automatic deletion/deduplication occurs. No raw bearer values belong in diagnostics. Large tables require measuring update/DDL lock impact before production rollout.

Deployment order:

1. Announce sign-in/reset-link invalidation and take an operator-managed backup.
2. Stop old backend/auth writers; mixed old/new rolling operation is unsupported.
3. Apply the forward migration, install matching validated configuration, then deploy both matching apps.
4. Sign in, bootstrap browser CSRF and verify revocation/refresh/recovery on the target environment.

The new migration has an explicit transaction, while migration tracking/coordination still uses the existing runner. A crash after migration commit but before the tracking insert remains a runner limitation; distributed migration locks, global transactional runner and seeding safety are separate work. Rolling code back does not restore raw secrets or epochs. Use a compatible forward repair/restore plan, not an automatic down migration.

## Regression checks

`pnpm check` covers typing, formatting/lint, both builds, unit/component coverage and infrastructure policies. `pnpm test:integration` first verifies representative predecessor data upgrade and duplicate-preflight rollback on separate owned fixtures, then runs fresh-schema PostgreSQL/Redis tests. `pnpm test:e2e` exercises the shared HTTP bootstrap and compiled auth-service. `pnpm test:docker` verifies actual image packaging/runtime. `pnpm test:diagnostics:runtime` proves artifact isolation with a controlled real RPC/DB failure.

An independent narrow RFC6265-aware jar checks Max-Age/path/host/Secure behavior; the installed superagent jar ignores Max-Age and cannot prove expiration. Server Origin/CSRF tests and cookie attribute assertions are separate from that jar; it is not a full browser SameSite implementation. Strict 85% coverage remains a separate objective; do not lower or rerecord component baselines merely to pass.
