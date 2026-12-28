# ADR 0001: authoritative authentication sessions

Status: accepted design. Date: 2026-12-02.

## Context

The previous refresh lifecycle read, revoked and inserted tokens in separate commits. Concurrent callers could create two successors; a failed insert could consume the predecessor without creating a replacement. Password reset/change and legacy rehash also used separate stale reads/writes. Access checks trusted an indefinitely cached user epoch and historical role claims, so clearing cookies or changing account state did not reliably revoke access. CAPTCHA advertised a threshold without providing an enforced single-use login proof. Cookie scope, time units and raw-URL CSRF exemptions were inconsistent.

The backend/auth-service split remains useful: interactive Argon2 work stays outside the REST process. A replacement identity platform or universal repository framework is unnecessary for these defects.

## Decision

PostgreSQL is the security authority. A stable session ID and credential epoch bind both token types to current account/session state. Each access decision checks active user/session/role; permission decisions read current database permissions. Redis caches cannot grant stale authority. This adds an indexed database read to access validation and deliberately trades some availability/latency for explicit revocation semantics.

Auth application handlers own policy and short transaction orchestration through a narrow authentication-state port. Transactions lock user before session/token/proof rows. Expensive hashing and external mail work stay outside. Final credential snapshot/epoch/account validation prevents late asynchronous work from undoing a completed change. Expected denials return a result so intentional revocation/counter/proof changes commit; unexpected persistence failures roll back.

Refresh records store SHA256 digests and belong to one stable session family. A transaction consumes one predecessor and inserts one successor. Known consumed-token reuse revokes that family, including a concurrent winner, and never another session. No replay grace is introduced. Clients serialize refresh and sign in again after an uncertain rotation result. Absolute session expiry bounds the formerly sliding refresh lifetime.

Recovery consumption, password update, epoch advance and required revocation are atomic. Digest storage protects authentication tables; delivery context still carries the raw recovery URL and remains a separate retention/outbox concern. Forgot-password revalidates the final account identity before persisting or dispatching recovery material.

CAPTCHA verification and proof creation are atomic on current challenge state. The proof stores only its digest, exact account subject, purpose and expiry, and auth-service consumes it with the protected credential decision. Existing pool generation is retained. Sharing its pure schema is required for a real foreign key and cross-service proof validation, not a general module reorganization.

HTTP presentation centralizes credential source, signed/bound CSRF proof, exact origins and cookie descriptors. Browser login needs preauth bootstrap, session proof binds the refresh credential, and native bearer requests do not require browser cookies. Resolved route identity determines policy; raw encoded URLs cannot choose a weaker policy. Production host-only Secure prefixes prevent sibling-domain injection under the stated trust model. Caller-authenticated RPC metadata protects the internal application boundary; network isolation/TLS remains required for confidentiality.

## Compatibility and consequences

SID-less legacy access tokens cannot be mapped to an individual device's session. A maintenance cutover explicitly invalidates legacy sessions and reset links, retains historical rows and converts bearer columns to digests. Both services and configuration deploy together; mixed old/new rolling operation is unsupported. Duplicate legacy refresh secrets fail preflight without automatic deletion. See [deployment and client migration](../authentication.md).

Already admitted business requests may finish after a later revocation; no retroactive cancellation is promised. PostgreSQL unavailability fails authentication closed. Strict replay policy can inconvenience legitimate concurrent browser clients. Production protects the shared metadata secret with [mutual TLS](0020-auth-rpc-identity.md). A lost reply can still follow a successful rotation. Follow the [indeterminate result procedure](0021-auth-rpc-outcomes.md).

Dormant magic-link code is not activated as a new authentication method. Global migration-runner locking/tracking crash recovery, seeding, durable mail delivery/outbox, general logging/transport lifecycle, pool recovery and dependency packaging remain separate work. The component coverage floor is not the independent 85% coverage objective.

## Verification obligations

Real independent PostgreSQL connections must prove single-winner/rollback/revocation ordering, stale credential rejection and no lost counter updates. HTTP tests cover all modes, CSRF/encoded routes, cookie lifetime/scope and actual compiled RPC. Upgrade tests cover representative predecessor rows, digest parity and duplicate rollback. Runtime artifact tests retain the owned DB guard, positive failed-INSERT oracle and canonical upload snapshot scan. Unit coverage must instrument the credential decisions and their negative branches.
