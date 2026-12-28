# 0026 Offline inspection of restored state

Accepted for M5.2.

## Context

Starting backend also starts maintenance. Re-creating an object under the same key can change its version. A read of the latest object cannot prove the identity used by a pending challenge or a deletion rule.

## Decision

Run the backend image's standalone verify-restore action as a separate read-only principal. Supply an independently protected inventory from the fenced source. Verify target binding, migration/seed state, public key references, active CAPTCHA settings, owner, namespace, cursor, exact versions, content and available stock. Keep decryption keys out of this job.

## Consequences

Missing evidence, a failed read, a version mismatch or inconsistent history blocks admission. A new write key must be active before application writes. Check material, expiry and scope through the secret store separately. No remapping, deletion, automatic bind, SMTP or privilege repair belongs to inspection.

## Verification

Use [restore inspection](../recovery-drill.md) and [role tests](../postgres-roles.md) with a versioned store, bad inventory, missing rights and both key generations. A successful inspection alone grants no permission to run.
