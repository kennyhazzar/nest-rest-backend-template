# ADR 0013 — Ready-to-send HTML with Handlebars

**Status** Accepted in M5.0.

## Contract

Store trusted HTML with optional Handlebars expressions. Authors provide the final layout, links and CSS. None of the four supplied templates needs MJML. A feature flag would keep the compiler installed, a build step would retain its tooling and neither solves existing database overrides. There is no new compiler, automatic conversion, preview service or schema change.

`EmailTemplateRenderer` still requires a valid identifier and a live, enabled record. Nonempty database content wins, including whitespace. Only NULL or an empty string selects the packaged HBS file. An invalid override fails without substituting a file. The queued subject wins when nonempty. The database subject stays literal. The four fallbacks and their variable contracts stay unchanged. There are no new producers.

The [format predicate](../../apps/backend/src/modules/mail/application/template-format.ts) reserves opening and closing `mjml` and `mj-*` tag markers anywhere, including comments and fragments. Use entities for literal examples. Check writes and the resulting locked row on activation before commit. A legacy row can still be disabled, deleted or repaired. Check the selected source and rendered result because external writes, old records and conditional output can escape the write check. The renderer never imports MJML or consults working-directory configuration.

Keep the isolated Handlebars instance, strict variables, escaped output, JSON-only context, restricted syntax and prototype controls. The existing caps cover source and individual string length, context depth and size, and rendered bytes. A trusted author must still review URL schemes, CSS and loop cost. Static checks cannot guarantee all branches or sanitize arbitrary HTML.

## Operational consequences

`unsupported_template_format` is permanent during preparation. The current owner records the reason on mail and attempt, removes sensitive payload and never starts SMTP or another delivery cycle. Existing fencing and [outcome rules](0005-delivery-outcomes-and-preferences.md) still apply. The queue retains only references. A pending letter resolves its template during preparation and already prepared mail can still use the old text.

Follow the [maintenance procedure](../data-recovery.md#switching-from-mjml-to-html) before enabling workers. Verify writes, activation rollback, the read-only CLI, real Mailpit delivery through the outbox and permanent failure without delivery on legacy data. Keep auth variables and MIME out of evidence.
