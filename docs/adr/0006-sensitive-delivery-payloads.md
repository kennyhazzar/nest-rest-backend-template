# ADR 0006 — Short-lived encrypted delivery payloads

Accepted in M3.

## Decision

Authentication stores the digest of a recovery token. A worker that resumes after a restart also needs the original token to build the link. Creating a new token for each worker attempt would change the user's credential. Sending synchronously would hold a business transaction across SMTP. Instead, the issuing transaction creates one encrypted delivery payload together with the recovery, mail and outbox rows.

For recovery, the payload contains the opaque token. The worker constructs the link in memory using the configured origin. For direct mail, the payload holds the subject and validated JSON context within a 32 KiB limit. Broker messages carry technical references. The outbox, attempt history and diagnostics carry no recovery link or message body.

AES-256-GCM binds the payload to its format, purpose, mail ID, recipient user, recovery ID, expected credential epoch, exact mailbox and expiry. The length-prefixed fields have a fixed order. The 12-byte nonce combines four random bytes with an eight-byte value from a non-cycling PostgreSQL sequence. Both services receive the same deployment-specific keyring with one active write key. A bad authentication tag is a terminal integrity failure.

## Rotation, expiry and recovery

1. Distribute old and new keys to both applications before switching the write ID. Keep old keys while live envelopes need decryption or retained direct/operator requests need their original keyed fingerprint.
2. A replica missing a required historical key suspends SMTP job acquisition. Reference publication, reconciliation and expiry cleanup can continue. A claim also checks the actual envelope key before consuming the event.
3. Recheck the recovery digest, owner, exact recipient, credential epoch, use, revocation and expiry before submission. Terminal outcomes remove the encrypted payload. Revocation and expiry deny further use. A bounded sweeper removes expired or obsolete copies after an interruption.
4. After a restore, sequence rewind, clone or promotion that lost writes, install a fresh write key **before the first write**. Reusing the previous key after a sequence rewind breaks the nonce uniqueness guarantee. Keep required historical keys for decryption and restrict sequence reset privileges.

A database delete covers the active row. Backups, WAL, replicas, worker memory and the recipient's mail system have separate retention and access controls. An already authorized submission may reach SMTP after revocation. Redeeming the token still requires the current authentication state.

The tests cover identity binding, tampering, overlap rotation and withholding a claim when a key is missing. [Payload tests](../../test/unit/delivery-payload.spec.ts) · [Worker readiness tests](../../test/integration/m3-delivery-readiness.spec.ts) · [Key operations](../data-recovery.md#delivery-keys-and-outcomes)
