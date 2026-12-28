# ADR 0015 — Production dependencies and runtime images

**Status** Accepted in M5.0.

## Decision

Start both build paths from the same digest-pinned Node 22.24.0 Alpine base and activate the integrity-pinned package manager. Run a full frozen install for compilation and a separate `pnpm install --prod --frozen-lockfile` for packaging, including approved native scripts. Copy the complete production link structure. Pruning the builder in place would make the release depend on the mutable development install.

Use the pinned Alpine 3.25 runtime with updated APKs, CA certificates, libatomic and libstdc++. Copy Node and its entrypoint from the matching builder. Leave npm, Corepack, Yarn, pnpm and the development toolchain behind. Use UID/GID 1000 and preserve the application working directory and writable backend log and upload directories. Never ship a local configuration or credentials. Keep the default-deny Docker context.

Each image carries its compiled contracts, including the proto. The backend also needs four HBS templates, translations, logging transports, the operator CLI, migrations and metadata. The development and test entrypoint stops on migration failure. Production uses [separate release jobs](0019-release-roles.md) and preflight at service startup. The auth service never owns migrations.

## Trade-offs and verification

The shared root manifest still gives both services the union of production dependencies. Per-service workspaces would require a separate package boundary review. Base digests pin inputs, while an APK update can change on subsequent builds. Capture the actual package inventory and scan the exact image IDs exercised by smoke tests. Refresh Node, Alpine and the scanner deliberately.

Check the production graph against the lockfile, native Argon2, DNS, CA bundle, runtime assets and application identity. Verify initial migrations, failed startup, health, real REST-to-gRPC login and restart with preserved data. [Image checks](../../test/infrastructure/runtime-image.cjs) and [security checks](0016-supply-chain-checks.md) run before cleanup.
