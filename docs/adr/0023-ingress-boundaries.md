# ADR 0023 — Explicit ingress and management zones

Accepted design for M5.1.

## Decision and consequences

Separate client, management, probe and service traffic at the ingress. Match an explicit method and path, deny unknown paths and discard forwarded values from untrusted peers. Only the final trusted proxy supplies the canonical client address. Terminate public HTTPS at a controlled boundary and protect the final hop. Production disables Swagger and the local static wildcard.

The browser contract uses exact HTTPS origins, host-only secure cookies and a CSRF proof bound to the current session or pre-login state. A rejected proof must leave the valid tuple intact. Bearer and cookie modes retain their distinct rules. Permission and owner checks still apply behind the proxy.

Network reachability cannot be inferred from controller decorators. Health checks reveal operational detail. Keep them private. Database readiness alone does not establish RPC, quota or SMTP availability.

## Verification

Compare [the zone table](../ingress.md) with the [registered routes](../../test/e2e/app-health.e2e-spec.ts). Exercise an HTTPS client and proxy locally. Repeat browser and direct reachability checks from each real zone.

[Production rollout](../production-deployment.md)
