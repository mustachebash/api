# Mustache Bash API

## Product availability and tier rollovers

Apply [the additive SQL migration](schema/product-availability.sql) before deploying this API, including when starting with a fresh development database. The existing `available_from` and `available_until` columns store UTC timestamps. The migration also adds `next_tier_product_id` and the deadline used to honor checkout grace after a scheduled archive.

The product create and update endpoints accept the following fields.

| API field           | Database column        | Legacy fallback          |
| ------------------- | ---------------------- | ------------------------ |
| `availableFrom`     | `available_from`       | `meta.saleStartsAt`      |
| `availableUntil`    | `available_until`      | `meta.saleEndsAt`        |
| `nextTierProductId` | `next_tier_product_id` | `meta.nextTierProductId` |

Send dates as ISO 8601 timestamps with a timezone. A non-null column takes precedence over its metadata counterpart. To clear a setting entirely, set the field to `null` and remove its legacy metadata key. Existing metadata can stay in place during rollout. Public event settings also expose the effective dates through the legacy metadata fields for storefront compatibility.

- For an independent product, configure a start and/or an end. An inactive product with a start becomes active when its window opens if it has inventory. An end closes an active product. With neither date, status is managed as before.
- For a timed tier handoff, set the outgoing tier’s end and successor. The successor needs no start of its own. If it has one, that start still applies. Successors for timed handoffs must belong to the same event. The event’s current ticket advances when it points to the outgoing tier or has no current ticket. A quantity rollover uses the same successor field.
- At a scheduled cutoff, the product leaves the storefront. Checkout can still accept its original product ID and price for five minutes from the cutoff, including after the successor goes live. A manual or quantity archive closes checkout immediately.

The API reconciles product windows at startup, once per minute, and before checkout and public event settings. It processes overdue changes and linked tiers even if the API was offline across multiple cutoffs.
