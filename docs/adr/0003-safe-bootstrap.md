# ADR 0003 — Preserve installed grants and bootstrap ownership

Accepted in M3.

## Decision

The [dedicated production installer](0019-release-roles.md) uses the same transaction as the development bootstrap. One backend bootstrap transaction installs roles, grants, the initial administrator and templates. A locked singleton records installation provenance and catalog version. The migration runner can mark a database `fresh_pending` only when it began from an empty managed schema and history in the same run. Bootstrap rechecks the relevant tables under lock. If provenance is lost between migration commits, the existing-installation rules apply. Expensive password hashing runs before the transaction.

Roles and templates have unique names. A grant's natural key is its role type, action and subject, including disabled and soft-deleted rows. A nullable system key identifies installer-created rows. A matching name on a legacy row leaves ownership with the installation. Conflicting identities stop bootstrap.

| Entity | Fresh database | Existing database or restart |
| --- | --- | --- |
| Roles and grants | Install the catalog defaults. | Preserve existing IDs, custom grants, effective permissions and tombstones. Insert a missing catalog grant disabled. Enabling it requires an explicit policy change. |
| Administrator | Create the bootstrap account against the exact eligible admin role. | Preserve the current account. An installation without an eligible administrator requires an operator decision. |
| Mail and notification templates | Install initial content. | Preserve edits and deletions. A restart cannot recreate a missing historical default or take over a custom template. |

## Consequences

Rebuilding defaults from a row count would overwrite installation policy. Inferring ownership from content would let a future template release overwrite a user's edit. Serializing bootstrap also gives two concurrently starting replicas the same installed catalog. A failed component rolls back the entire bootstrap.

Before enforcing grant uniqueness, conversion compares state, ownership and references within each duplicate group. Only equivalent rows with confirmed deployment-local IDs can be merged. The operator supplies a protected report destination for the removed IDs. Conflicting states or unverified references stop conversion. Applications that store grant IDs elsewhere must resolve those references before approving a merge.

The seed suite verifies rollback, concurrent starts, historical administrator eligibility, custom grants and tombstones. [Seed integration tests](../../test/integration/m3-seed.spec.ts) · [Duplicate handling during upgrade](../data-recovery.md)
