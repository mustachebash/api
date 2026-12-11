/**
 * Products Service
 * Handles all product actions
 * @type {Object}
 */
import { sql, type JSONValue } from '../utils/db.js';
import type { TransactionSql } from 'postgres';
import { v4 as uuidV4 } from 'uuid';

class ProductsServiceError extends Error {
	code: string;
	context: unknown;

	constructor(message = 'An unknown error occured', code = 'UNKNOWN', context?: unknown) {
		super(message);

		this.name = this.constructor.name;
		this.code = code;
		this.context = context;

		Error.captureStackTrace(this, this.constructor);
	}
}

const productColumns = ['id', 'status', 'type', 'name', 'description', 'admission_tier', 'price', 'event_id', 'target_product_id', 'promo', 'max_quantity', 'created', 'updated', 'updated_by', 'meta'];

// The existing availability columns store UTC timestamps without a time zone.
export const productScheduleColumns = sql`
	available_from AT TIME ZONE 'UTC' AS available_from,
	available_until AT TIME ZONE 'UTC' AS available_until,
	next_tier_product_id
`;

const convertPriceToNumber = (p: ProductRow): Product => ({ ...p, price: Number(p.price) });

export type ProductType = 'ticket' | 'upgrade' | 'bundle-ticket' | 'accomodation';
export type Product = {
	id: string;
	status?: string;
	price: number;
	name: string;
	description: string;
	type: ProductType;
	maxQuantity: number | null;
	availableFrom?: Date | null;
	availableUntil?: Date | null;
	nextTierProductId?: string | null;
	eventId?: string;
	admissionTier?: string;
	targetProductId?: string;
	promo?: boolean;
	created?: Date;
	updated?: Date;
	updatedBy?: string | null;
	meta: Record<string, unknown>;
};

type ProductRow = Omit<Product, 'price'> & { price: string };

type ProductSchedule = Pick<Product, 'id' | 'meta' | 'availableFrom' | 'availableUntil' | 'nextTierProductId'>;
type ScheduledProduct = ProductSchedule & {
	eventId: string | null;
	status: string | null;
	maxQuantity: number | null;
	checkoutGraceUntil: Date | null;
};

const scheduledProductColumns = sql`id, event_id, status, max_quantity, checkout_grace_until, meta, ${productScheduleColumns}`;
const checkoutGraceMs = 5 * 60 * 1000;

function getNextTierProductId({ id, meta, nextTierProductId }: ProductSchedule): string | null {
	const nextId = nextTierProductId ?? meta.nextTierProductId;
	if (typeof nextId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(nextId)) return null;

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

export function isProductAvailableForCheckout(product: Pick<ScheduledProduct, 'availableFrom' | 'availableUntil' | 'meta' | 'status' | 'checkoutGraceUntil'>, now: number): boolean {
	const { start, end } = getProductAvailability(product);
	if (start !== null && (start > now || (end !== null && start >= end))) return false;

	const graceUntil = end === null ? null : end + checkoutGraceMs;
	if (product.status === 'active') return graceUntil === null || now < graceUntil;

	// A manual or quantity archive does not grant a checkout grace period.
	return product.status === 'archived' && graceUntil !== null && product.checkoutGraceUntil?.getTime() === graceUntil && now < graceUntil;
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

export async function rollProductTier(product: ProductSchedule, trigger: 'quantity' | 'schedule'): Promise<ScheduledProduct | undefined> {
	const nextId = getNextTierProductId(product);

	return sql.begin(async tx => {
		// Checkout and the scheduler lock both rows in the same order.
		const tiers = await tx<ScheduledProduct[]>`
			SELECT ${scheduledProductColumns}
			FROM products
			WHERE id IN (${product.id}, ${nextId})
			ORDER BY id
			FOR UPDATE
		`;
		const current = tiers.find(tier => tier.id === product.id);
		if (!current || getNextTierProductId(current) !== nextId) return;
		let next = tiers.find(tier => tier.id === nextId);
		if (trigger === 'schedule' && next && next.eventId !== current.eventId) next = undefined;

		const now = Date.now();
		const { start, end } = getProductAvailability(current);
		const ended = end !== null && end <= now;
		if (current.status === 'archived') {
			if (trigger === 'schedule' && ended) return next;
			if (trigger === 'quantity' && current.checkoutGraceUntil) {
				await tx`UPDATE products SET checkout_grace_until = NULL WHERE id = ${current.id}`;
			}
			return;
		}

		if (trigger === 'schedule' && current.status === 'inactive' && start !== null && start <= now) {
			if (!ended) {
				if (await hasInventory(current, tx)) {
					await tx`UPDATE products SET status = 'active', checkout_grace_until = NULL, updated = now() WHERE id = ${current.id}`;
				}
				return;
			}
			// A whole window can elapse while the API is down. Advance it without granting grace.
		} else if (current.status !== 'active' || (trigger === 'schedule' && !ended)) {
			return;
		}

		const graceUntil = trigger === 'schedule' && end !== null && current.status === 'active' ? new Date(end + checkoutGraceMs) : null;
		await tx`
			UPDATE products
			SET status = 'archived', updated = now(), checkout_grace_until = ${graceUntil}
			WHERE id = ${current.id}
		`;

		if (!next || (next.status !== 'active' && next.status !== 'inactive') || !(await hasInventory(next, tx))) return;

		const nextStart = getProductAvailability(next).start;
		if (next.status === 'inactive' && (nextStart === null || nextStart <= now)) {
			await tx`UPDATE products SET status = 'active', checkout_grace_until = NULL, updated = now() WHERE id = ${next.id}`;
			next.status = 'active';
		}

		if (current.eventId) {
			await tx`
				UPDATE events
				SET meta = jsonb_set(meta, '{currentTicket}', to_jsonb(${next.id}::text))
				WHERE id = ${current.eventId}
				${trigger === 'schedule' ? tx`AND (meta->>'currentTicket' IS NULL OR meta->>'currentTicket' = ${current.id})` : tx``}
			`;
		}

		return next;
	});
}

export async function syncProductAvailability(eventId?: string): Promise<void> {
	const candidates = await sql<ScheduledProduct[]>`
		SELECT ${scheduledProductColumns}
		FROM products
		WHERE (
			(status = 'active' AND (available_until IS NOT NULL OR meta ? 'saleEndsAt'))
			OR (status = 'inactive' AND (available_from IS NOT NULL OR meta ? 'saleStartsAt'))
		)
		${eventId ? sql`AND event_id = ${eventId}` : sql``}
	`;

	const now = Date.now();
	const due = candidates
		.map(product => {
			const { start, end } = getProductAvailability(product);
			// Process earlier cutoffs first when two adjacent tiers are already active.
			const scheduledTime = product.status === 'active' || (start !== null && start <= now && end !== null && end <= now) ? end : start;
			return { product, scheduledTime };
		})
		.filter((candidate): candidate is { product: ScheduledProduct; scheduledTime: number } => candidate.scheduledTime !== null && candidate.scheduledTime <= now)
		.sort((a, b) => a.scheduledTime - b.scheduledTime);

	// Start linked chains at their outgoing tier when several cutoffs are due at once.
	const successors = new Set(due.map(({ product }) => getNextTierProductId(product)));
	const ordered = [...due.filter(({ product }) => !successors.has(product.id)), ...due.filter(({ product }) => successors.has(product.id))];
	for (const { product } of ordered) {
		let current: ScheduledProduct | undefined = product;
		const visited = new Set<string>();
		while (current && !visited.has(current.id)) {
			visited.add(current.id);
			current = await rollProductTier(current, 'schedule');
			if (current && (getProductAvailability(current).end ?? Infinity) > now) break;
		}
	}
}

function utcTimestamp(value: Date | null | undefined): string | null {
	return value?.toISOString().slice(0, -1) ?? null;
}

export async function createProduct({
	price,
	name,
	description,
	type,
	maxQuantity,
	availableFrom,
	availableUntil,
	nextTierProductId,
	eventId,
	admissionTier,
	targetProductId,
	promo,
	meta
}: Omit<Product, 'id'>) {
	if (!name || !description || !type) throw new ProductsServiceError('Missing product data', 'INVALID');
	if (typeof price !== 'number') throw new ProductsServiceError('Price must be a number', 'INVALID');
	if (type === 'ticket' && (!eventId || !admissionTier)) throw new ProductsServiceError('No event set for ticket', 'INVALID');
	if (type === 'upgrade' && (!targetProductId || !admissionTier)) throw new ProductsServiceError('No product target set for ticket upgrade', 'INVALID');
	if (type === 'bundle-ticket' && (!eventId || !targetProductId || !admissionTier)) throw new ProductsServiceError('No product target set for bundle ticket', 'INVALID');

	const product: Product = {
		id: uuidV4(),
		price,
		name,
		description,
		type,
		maxQuantity: maxQuantity || null,
		meta: {
			...meta
		}
	};

	if (type === 'ticket') {
		product.eventId = eventId;
		product.admissionTier = admissionTier;
		product.promo = Boolean(promo);
	}

	if (type === 'bundle-ticket') {
		product.eventId = eventId;
		product.targetProductId = targetProductId;
		product.admissionTier = admissionTier;
		product.promo = Boolean(promo);
	}

	if (type === 'upgrade') {
		product.targetProductId = targetProductId;
		product.admissionTier = admissionTier;
		product.promo = Boolean(promo);
	}

	if (type === 'accomodation') {
		product.eventId = eventId;
		product.admissionTier = admissionTier;
		product.promo = Boolean(promo);
	}

	try {
		const [createdProduct] = (
			await sql<ProductRow[]>`
			INSERT INTO products ${sql({ ...product, availableFrom: utcTimestamp(availableFrom), availableUntil: utcTimestamp(availableUntil), nextTierProductId: nextTierProductId ?? null, meta: sql.json(product.meta as JSONValue) })}
			RETURNING ${sql(productColumns)}, ${productScheduleColumns}
		`
		).map(convertPriceToNumber);

		return createdProduct;
	} catch (e) {
		throw new ProductsServiceError('Could not create product', 'UNKNOWN', e);
	}
}

export async function getProducts({ eventId, type }: { eventId?: string; type?: string } = {}) {
	try {
		const products = await sql<ProductRow[]>`
			SELECT ${sql(productColumns)}, ${productScheduleColumns}
			FROM products
			WHERE true
			${eventId ? sql`AND event_id = ${eventId}` : sql``}
			${type ? sql`AND type = ${type}` : sql``}
		`;

		return products.map(convertPriceToNumber);
	} catch (e) {
		throw new ProductsServiceError('Could not query products', 'UNKNOWN', e);
	}
}

export async function getProduct(id: string) {
	let product;
	try {
		[product] = (
			await sql<ProductRow[]>`
			SELECT ${sql(productColumns)}, ${productScheduleColumns}
			FROM products
			WHERE id = ${id}
		`
		).map(convertPriceToNumber);
	} catch (e) {
		throw new ProductsServiceError('Could not query products', 'UNKNOWN', e);
	}

	if (!product) throw new ProductsServiceError('Product not found', 'NOT_FOUND');

	return product;
}

export async function updateProduct(id: string, updates: Record<string, unknown>) {
	for (const u in updates) {
		// Update whitelist
		if (!['name', 'price', 'description', 'status', 'maxQuantity', 'availableFrom', 'availableUntil', 'nextTierProductId', 'meta', 'updatedBy'].includes(u))
			throw new ProductsServiceError('Invalid product data', 'INVALID');
	}

	if (Object.keys(updates).length === 1 && updates.updatedBy) throw new ProductsServiceError('Invalid product data', 'INVALID');

	const { availableFrom, availableUntil, ...fields } = updates;
	const values = {
		...fields,
		...(availableFrom !== undefined && { availableFrom: utcTimestamp(availableFrom as Date | null) }),
		...(availableUntil !== undefined && { availableUntil: utcTimestamp(availableUntil as Date | null) }),
		...(updates.status !== undefined && { checkoutGraceUntil: null })
	};

	let product;
	try {
		[product] = (
			await sql<ProductRow[]>`
			UPDATE products
			SET ${sql(values)}, updated = now()
			WHERE id = ${id}
			RETURNING ${sql(productColumns)}, ${productScheduleColumns}
		`
		).map(convertPriceToNumber);
	} catch (e) {
		throw new ProductsServiceError('Could not update product', 'UNKNOWN', e);
	}

	if (!product) throw new ProductsServiceError('product not found', 'NOT_FOUND');

	return product;
}
