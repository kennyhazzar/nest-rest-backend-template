# 0030 Safe service events and request identity

Accepted for M5.2.

## Context

Redacting selected JSON keys cannot bound arbitrary Nest or SDK messages. A syntactically valid client correlation ID can itself carry sensitive data.

## Decision

Emit schema-checked production events on stdout. Generate a server UUID for HTTP and propagate it internally. Use separate call identities and bounded error projections. Keep request contents, exception messages and arbitrary context outside the event format. Send production events through the platform collector. Preserve local development logging and the separate CI diagnostic schema.

## Consequences

Clients must read the response ID. Fixed error codes and safe details replace unsafe reflection. Report missing observations explicitly. Protect database audit records, proxies, native crash output and collector storage separately.

## Verification

Check final stdout and stderr including early failure, validation and rejection. Test an inbound UUID, chunk boundaries, malformed records and transport failure. See the [signal contract](../operational-signals.md).
