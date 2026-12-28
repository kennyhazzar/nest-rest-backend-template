# 0027 One owner for service shutdown

Accepted for M5.2.

## Context

Framework shutdown callbacks operate on different resources. Their order alone cannot identify work still running after a client disconnects. Deciding by HTTP finish alone can cut off committed work.

## Decision

Create one RuntimeLifecycle before loading the service. Start admitting work after listen. Synchronously close admission on the first signal. Hold independent references to the response, actual handler, RPC, child writes, worker and periodic work. Drain against a common monotonic deadline. Let the owner call Nest close once, then flush telemetry. Test harnesses use the same owner without process signals.

## Consequences

Live reports process availability. Ready requires admission and a bounded database check. Other capabilities have independent controls. Timeouts and failed cleanup remain failures. A blocked event loop still requires a supervisor.

## Verification

See [operations](../operations.md). Test duplicate signals, incomplete requests, a detached handler, a committed RPC and actual PID 1 exit on both images.
