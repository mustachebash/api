# Mustache Bash API

## Timed product rollovers

Set `meta.saleEndsAt` to an ISO 8601 timestamp with a timezone and set `meta.nextTierProductId` to the successor’s product ID on the active tier. The existing product create and update endpoints accept both fields in `meta`. Quantity rollovers use the same `meta.nextTierProductId`.

At the cutoff, the API archives the active tier and activates its successor in the same transaction. The successor must belong to the same event and can be inactive or already active. If the outgoing product is the event’s current ticket, or the event has no current ticket, the API also updates `event.meta.currentTicket`. Any sale window configured on the successor still applies.

The API checks for due rollovers at startup, once per minute, and before serving public event settings or processing checkout. If only `meta.saleEndsAt` is set, sales stop at the cutoff without a tier change.
