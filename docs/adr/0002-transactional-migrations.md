# ADR 0002 — Atomic migration and history tracking

Accepted in M3.

## Decision

A dedicated PostgreSQL connection owns a session advisory lock across the entire migration run. Each migration file has its own transaction. The runner executes the SQL, verifies the resulting managed catalog and inserts the tracking row before committing. The [production migration job](0019-release-roles.md), local image startup and the disposable database runner share this executor. The disposable runner first verifies ownership on the connection it passes to the executor.

Before applying SQL, the runner verifies the database identity and writable state, the journal, SQL files and snapshot metadata. Under the lock it checks that tracking rows form the expected prefix in insertion order, with the original timestamps and checksums. It compares the physical catalog with the expected stage, including managed columns, constraints and indexes. Gaps in generated tracking IDs can follow a rollback. A missing history entry for an already-applied credential migration requires operator investigation.

The two historical SQL files have pinned raw SHA256 digests and statement boundaries. All statements of `0000_initial` run. For `0001_auth_sessions` the executor owns the outer transaction and runs the reviewed body, including its procedural blocks. Later files follow the Drizzle journal and statement breakpoints. PostgreSQL executes their statements inside a temporary function within the runner's transaction, which prevents a file from committing independently.

## Failure and recovery

A second runner waits up to 30 seconds for the owner. After `MIGRATION_BUSY` it can retry from the stored prefix. A crash before commit rolls back both SQL and tracking. If the commit reply is lost, the next owner reads both history and catalog before choosing the next file. An inconsistent prefix or managed schema stops the upgrade. Restore a consistent database or approve a repair that accounts for both DDL and data changes, including credential epochs.

A process-local mutex cannot coordinate containers. An external lock would introduce a second availability dependency. One transaction for the whole history would hold DDL locks across unrelated versions. Session ownership with one transaction per file keeps the last completed version recoverable. Other migration tools and manual DDL still require a coordinated maintenance window.

The process tests cover concurrent owners, interrupted transactions, lost acknowledgements and damaged history. [Migration regression tests](../../test/infrastructure/m3-migration.cjs) · [Upgrade procedure](../data-recovery.md)
