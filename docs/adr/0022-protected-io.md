# ADR 0022 — Protected Redis, SMTP and object storage

Accepted design for M5.1.

## Decision and consequences

All production clients require verified TLS and a configured DNS host. Give the worker, publisher, CAPTCHA cache, quota store and legacy purge distinct identities. Keep BullMQ's production database 1 separate from cache database 0. A SELECT error must stop queue work even if INFO succeeds. Recheck each socket on reconnect. Keep queue clients and cache hints independent of the authoritative PostgreSQL transaction.

Require implicit TLS or mandatory STARTTLS for SMTP. Peer verification failure prevents submission. Preserve partial acceptance, unknown outcomes and operator review after a possible submission. Use HTTPS S3 with private credentials, a dedicated namespace, ownership marker, conditional puts, versioning and version-specific cleanup. Check the actual bucket hostname for virtual hosting.

Sharing one permissive endpoint or falling back to local plaintext would silently change who may access data. Endpoint-specific ACLs remain the deployment owner's responsibility. Broker loss delays delivery. Cache loss permits database recovery. Unavailable storage cannot justify activating an incomplete challenge.

## Verification

Run [protected client probes](../../test/infrastructure/secure-io.cjs), [SMTP probes](../../test/infrastructure/secure-io-smtp.cjs), delivery integration and CAPTCHA E2E. Confirm IAM and Redis command permissions on the target service.

[Production rollout](../production-deployment.md)
