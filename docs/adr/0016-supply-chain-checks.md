# ADR 0016 — Dependency audits and verification of tested images

**Status** Accepted in M5.0. Each new risk requires a separate decision.

## Local release checks

Use the pinned Node and Corepack pnpm versions. After a frozen install and the normal build, run these commands against a local Linux Docker engine with BuildKit. Keep the system `tar` command available for OCI descriptor inspection. Allow network access for the registry, pinned images and a fresh vulnerability database.

```sh
pnpm audit:security
docker pull aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36
pnpm test:docker:security
pnpm test:diagnostics:runtime
```

The ordinary local `pnpm test:docker` runs smoke and physical inventory without the scanner. The protected command includes that work. The separate runtime-secret regression deliberately fails before restart to exercise the artifact contract. Only the positive smoke is eligible for image verification.

## Dependency decisions

The [audit runner](../../test/infrastructure/dependency-audit.cjs) invokes pinned pnpm against the npm registry for full and production scopes. Parse JSON, check metadata and reconcile findings with exit codes and severity counters. Missing results, protocol changes, malformed paths and network errors stop acceptance. Keep every finding visible. The same GHSA can affect several installed versions.

Reject Critical and High. For Moderate and Low compare scope, advisory ID, exact package version, severity and the digest of reported paths with the [reviewed ledger](../../test/infrastructure/security-risks.json). At the 100-path reporting limit also bind the decision to all reachable incoming edges in the lockfile. Inspect actual parent constraints and use of the affected API before requesting a time-limited decision. Record the reason and review deadline. Unreviewed, changed, stale or expired decisions fail the check. Removing a dependency can require retiring its previous decision.

## Image identity and isolation

Capture ownership and image ID at build time, run containers by ID, compare their identities and follow the physical production dependency links. Save each owned image by immutable ID before cleanup. A second build could contain different system packages. The config ID, archive SHA256 and a future registry manifest digest identify different objects. Record the source revision and, for local changes, a separate working-tree manifest.

The classic Docker store can use the config digest as the local ID. Containerd can use an OCI index instead. When BuildKit omits the config digest, follow the archive's verified SHA256 descriptors from that ID through exactly one matching platform to the config. Both Trivy outputs must identify that config. Require two distinct local IDs and two distinct configs. Count real package directories once, following pnpm links separately. Account for the root manifest and sample manifests shipped inside packages. The scanner can merge duplicate examples, but an extra package or a missing installed dependency fails verification.

Use one [pinned scanner](../../test/infrastructure/image-security.cjs) with a fresh schema-v2 database at most 24 hours old. Verify tool provenance when updating the pin. Scan the archives offline with no fixture mount, daemon socket, credentials or application network. Check vulnerability JSON for system and language packages and generate a separate CycloneDX SBOM. Compare both reports against the tested platform, image ID and inventory. Missing evidence, unknown findings, an incomplete pair or a changed database or archive stops acceptance. An npm decision does not waive an image finding. Review Node releases independently of OS and npm results.

Only the local protected command accepts `M5_SBOM_DIRECTORY`. Set it to a new absolute directory outside the checkout with a private existing parent to retain SBOMs for review. Keep those files access-controlled. Raw reports, archives and scanner stderr stay out of CI artifacts. The only diagnostic upload uses the existing validated snapshot.

## Time-limited decisions

The M5.0 review covers the current full and production paths for `semver@7.8.5` and `cron-parser@4.9.0`. Keep the [npm ledger](../../test/infrastructure/security-risks.json) separate from the [image ledger](../../test/infrastructure/image-risks.json). Both decisions run through **2027-01-31 UTC**. From 2027-02-01 the gates fail until the affected packages are fixed and stale entries removed, or the owner approves a new review.

The image decision covers seven exact CVE, package and version combinations in each tested `linux/amd64` runtime. Each role consumes its own entries once. The finding must be Medium, belong to the scanner's Node package inventory and match an installed production package. All findings and severity counts remain visible. A new finding, a duplicate, a missing expected finding or an expired decision fails the check. No decision applies to an OS package or a different platform.

Recheck the BullMQ pins, the other consumers of semver 7 and the logging dependency chain before the deadline. Reassess exposure before allowing caller-supplied cron expressions, version ranges or glob patterns. A successful gate with reviewed findings still carries the documented risk.

## Enforcement

[Quality gates](../../.github/workflows/quality.yml) retain the two OS jobs and three disposable tiers. The Docker tier runs the protected command. [Security gates](../../.github/workflows/security.yml) add the dependency check on pull requests and pushes to main. Daily and manual runs also rebuild and scan both services. Require the six checks in repository settings when enabling branch protection. Never infer remote status from local checks.
