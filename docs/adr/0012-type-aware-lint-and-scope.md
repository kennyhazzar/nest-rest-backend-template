# ADR 0012 — Type-aware lint and source coverage

**Status** Accepted in M4.

## Decision

`pnpm lint` runs Oxlint 1.96.0 with the pinned oxlint-tsgolint 7.0.2009 engine and checks formatting with Prettier. The project keeps 15 type-aware rules within its established rule policy. Warnings fail the gate. The configuration preserves the meaning of the existing scoped ESLint disable comments. The old formatting rule is covered by Prettier, including when lint runs on its own. [Rule policy](../../.oxlintrc.json) · [Implementation](../../scripts/lint.cjs)

Every invocation enumerates `.ts`, `.mts` and `.cts` files below `apps`, `libs` and `test`, including new files before Git tracking. It compares that inventory to Oxlint discovery and checks membership in the root TypeScript project. In its actual lint pass the wrapper selects the platform executable from the installed engine package. It requires the JSON file count, completed engine assignment with zero unmatched files, successful completion of the typed engine and an exact match of the paths visited by that engine. These final signals come from the pinned engine's debug output. A missing signal or a changed output format fails the gate. An engine upgrade must exercise the permanent positive and negative fixtures on Windows and Linux. [Coverage and failure fixtures](../../test/toolchain/lint.test.cjs)

## Adding files

The root configuration applies the same 15 semantic rules to every canonical file. The wrapper reads Oxlint's effective rule levels with `--print-config`, which resolves aliases and precedence. It requires each semantic rule to be enabled, rejects root `overrides` and `extends`, and disables nested config discovery. This keeps a file-specific rule exception from turning a successful engine visit into a syntax-only check. Existing scoped source directives remain subject to the unused-directive check.

A new ordinary source file is discovered automatically. Oxlint silently skips some minified names, including `file.min.ts`, `file-min.ts` and `file_min.ts`. If lint reports a missing path, use a supported name and check ignore patterns. A file excluded by the root project can receive inferred types in the underlying tool. Explicitly include a legitimate file in the root project when necessary. Moving the template to nested-only projects requires a reviewed change to the membership policy. The project uses one rule policy for all canonical roots.

## Fix mode and alternatives

`pnpm lint` checks without writing. Explicit `pnpm lint:fix` applies native fixes and runs scoped Prettier even when ordinary unfixable lint findings remain, preserving the failing exit code. A parser error, an unknown diagnostic or a tool/configuration failure stops the subsequent formatter pass. Native fixes already applied by the tool are ordinary working-tree edits.

A bare Oxlint invocation lacks the file and typed-project coverage guarantees. Keeping a second ESLint pipeline for unsupported filenames would retain the dependency graph and a second policy. The template instead reports the affected paths and blocks acceptance. Reconsider the version-specific trace adapter when upstream supplies a stable processed-file and typed-project reporting interface.
