# ADR 0020 — Mutual TLS and caller identity for authentication

Accepted design for M5.1.

## Decision and consequences

A shared metadata value alone does not provide transport confidentiality or server identity. Production uses grpc-js mutual TLS. The client dials one DNS name and port. The server verifies the client chain. Each endpoint verifies an exact DNS SAN for the opposite role. The controller checks the client identity and exactly one valid x-auth-service-key before dispatch. Invalid technical identity never represents a bad user password.

Use separate signing authorities for clients and servers. Mount only the remote trust bundle and the process's own chain and key. Provisioning must prove the PKI domains are separate, including roots omitted from a presented chain. Confirm overlap and withdrawal with new channels, then drain old connections. Development and test may use isolated plaintext. No production fallback listener is permitted.

An authenticated but compromised backend remains a trusted caller. Keep the service on a private network and rotate the independent application secret in a coordinated release.

## Verification

Run [identity tests](../../test/unit/auth-rpc-identity.spec.ts), the direct mTLS client, REST login and the real diagnostics RPC. Check the actual certificate issuer and SAN at deployment.

[Production rollout](../production-deployment.md)
