import type { TransactionSql } from 'postgres';
import type { Product, ProductType } from '../services/products.js';
import { isUuid } from './type-guards.js';
import { sql } from './db.js';

export const checkoutGraceMs = 5 * 60 * 1000;

// The existing availability columns store UTC timestamps without a time zone.
export const productScheduleColumns = sql`
	available_from AT TIME ZONE 'UTC' AS available_from,
	available_until AT TIME ZONE 'UTC' AS available_until,
	next_tier_product_id
`;

type ProductSchedule = Pick<Product, 'id' | 'meta' | 'availableFrom' | 'availableUntil' | 'nextTierProductId'>;
export type ScheduledProduct = ProductSchedule & {
	eventId: string | null;
	status: string | null;
	type: ProductType;
	maxQuantity: number | null;
};

export const scheduledProductColumns = sql`id, event_id, status, type, max_quantity, meta, ${productScheduleColumns}`;

export function getNextTierProductId({ id, meta, nextTierProductId }: ProductSchedule): string | null {
	const nextId = nextTierProductId ?? meta.nextTierProductId;
	if (!isUuid(nextId)) return null;

	const normalizedId = nextId.toLowerCase();
	return normalizedId === id ? null : normalizedId;
}

export function getProductAvailability({ availableFrom, availableUntil, meta }: Pick<Product, 'availableFrom' | 'availableUntil' | 'meta'>) {
	const parseDate = (column: Date | null | undefined, legacy: unknown) => {
		const time = column?.getTime() ?? (typeof legacy === 'string' ? Date.parse(legacy) : NaN);
		return Number.isFinite(time) ? time : null;
	};

	return {
		start: parseDate(availableFrom, meta.saleStartsAt),
		end: parseDate(availableUntil, meta.saleEndsAt)
	};
}

async function hasInventory(product: ScheduledProduct, tx: TransactionSql): Promise<boolean> {
	if (product.maxQuantity === null || product.maxQuantity <= 0) return true;

	const [{ available }] = await tx<{ available: boolean }[]>`
		SELECT COALESCE(SUM(oi.quantity), 0) < ${product.maxQuantity} AS available
		FROM order_items oi
		JOIN orders o ON o.id = oi.order_id AND o.status <> 'canceled'
		WHERE oi.product_id = ${product.id}
	`;
	return available;
}

export async function rollProductTier(tx: TransactionSql, product: ProductSchedule, trigger: 'quantity' | 'schedule'): Promise<ScheduledProduct | undefined> {
	const nextId = getNextTierProductId(product);

	// Checkout and the scheduler lock both rows in the same order.
	const tiers = await tx<ScheduledProduct[]>`
			SELECT ${scheduledProductColumns}
			FROM products
			WHERE id IN (${product.id}, ${nextId})
			ORDER BY id
			FOR UPDATE
		`;
	const current = tiers.find(tier => tier.id === product.id);
	if (!current || current.type === 'bundle-ticket' || getNextTierProductId(current) !== nextId) return;
	let next = tiers.find(tier => tier.id === nextId);
	if (next && next.eventId !== current.eventId) next = undefined;

	const now = Date.now();
	const { start, end } = getProductAvailability(current);
	const ended = end !== null && end <= now;
	if (current.status === 'archived') {
		if (trigger !== 'quantity' && ended) return next;
		return;
	}

	if (trigger !== 'quantity' && current.status === 'inactive' && start !== null && start <= now) {
		if (!ended) {
			if (await hasInventory(current, tx)) {
				await tx`UPDATE products SET status = 'active', updated = now() WHERE id = ${current.id}`;
			}
			return;
		}
		// A whole window can elapse while the API is down. Advance it without granting grace.
	} else if (current.status !== 'active' || (trigger !== 'quantity' && !ended)) {
		return;
	}

	// Move the storefront to the next tier at the cutoff while allowing existing carts to finish.
	if (trigger === 'quantity' || current.status === 'inactive' || (end !== null && end + checkoutGraceMs <= now)) {
		await tx`
				UPDATE products
				SET status = 'archived', updated = now()
				WHERE id = ${current.id}
			`;
	}

	if (!next || next.type === 'bundle-ticket' || (next.status !== 'active' && next.status !== 'inactive') || !(await hasInventory(next, tx))) return;

	const nextStart = getProductAvailability(next).start;
	if (next.status === 'inactive' && (nextStart === null || nextStart <= now)) {
		await tx`UPDATE products SET status = 'active', updated = now() WHERE id = ${next.id}`;
		next.status = 'active';
	}

	if (current.eventId) {
		await tx`
				UPDATE events
				SET meta = jsonb_set(meta, '{currentTicket}', to_jsonb(${next.id}::text))
				WHERE id = ${current.eventId}
				AND (meta->>'currentTicket' IS NULL OR meta->>'currentTicket' = ${current.id})
			`;
	}

	return next;
}
