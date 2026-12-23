/**
 * Products Service
 * Handles all product actions
 * @type {Object}
 */
import type { Metadata } from '../utils/db.js';
import { ServiceError } from '../utils/service-error.js';
import { sql } from '../utils/db.js';
import { type ScheduledProduct, scheduledProductColumns, getProductAvailability, getNextTierProductId, checkoutGraceMs, rollProductTier, productScheduleColumns } from '../utils/availability.js';
import type { ProductCreateInput, ProductUpdateInput } from '../utils/validation.js';
import { randomUUID as uuidV4 } from 'node:crypto';

class ProductsServiceError extends ServiceError {}

const productColumns = ['id', 'status', 'type', 'name', 'description', 'admission_tier', 'price', 'event_id', 'target_product_id', 'promo', 'max_quantity', 'created', 'updated', 'updated_by', 'meta'];

const convertPriceToNumber = (p: ProductRow): Product => ({ ...p, price: Number(p.price) });

export type ProductType = 'ticket' | 'upgrade' | 'bundle-ticket' | 'accomodation';
export type Product = {
	id: string;
	status: 'active' | 'inactive' | 'archived';
	price: number;
	name: string;
	description: string;
	type: ProductType;
	maxQuantity: number | null;
	availableFrom?: Date | null;
	availableUntil?: Date | null;
	nextTierProductId?: string | null;
	eventId: string | null;
	admissionTier: string | null;
	targetProductId: string | null;
	promo: boolean;
	created: Date;
	updated: Date;
	updatedBy: string | null;
	meta: Metadata;
};

type ProductRow = Omit<Product, 'price'> & { price: string };

export async function syncProductAvailability(): Promise<void> {
	try {
		const candidates = await sql<ScheduledProduct[]>`
		SELECT ${scheduledProductColumns}
		FROM products
		WHERE type <> 'bundle-ticket'
		AND (
			(status = 'active' AND (available_until IS NOT NULL OR meta ? 'saleEndsAt'))
			OR (status = 'inactive' AND (available_from IS NOT NULL OR meta ? 'saleStartsAt'))
		)
	`;

		const now = Date.now();
		const due = candidates
			.map(product => {
				const { start, end } = getProductAvailability(product);
				// Process earlier cutoffs first when two adjacent tiers are already active.
				let scheduledTime = start;
				if (product.status === 'active') {
					scheduledTime = end === null || getNextTierProductId(product) ? end : end + checkoutGraceMs;
				} else if (start !== null && start <= now && end !== null && end <= now) {
					scheduledTime = end;
				}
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
				const tier: ScheduledProduct = current;
				current = await sql.begin(tx => rollProductTier(tx, tier, 'schedule'));
				if (current && (getProductAvailability(current).end ?? Infinity) > now) break;
			}
		}
	} catch (e) {
		throw new ProductsServiceError('Could not sync availability', 'DB_ERROR', e);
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
}: ProductCreateInput): Promise<Product> {
	if (!name || !description || !type) throw new ProductsServiceError('Missing product data', 'INVALID');
	if (typeof price !== 'number') throw new ProductsServiceError('Price must be a number', 'INVALID');
	if (type === 'ticket' && (!eventId || !admissionTier)) throw new ProductsServiceError('No event set for ticket', 'INVALID');
	if (type === 'upgrade' && (!targetProductId || !admissionTier)) throw new ProductsServiceError('No product target set for ticket upgrade', 'INVALID');
	if (type === 'bundle-ticket' && (!eventId || !targetProductId || !admissionTier)) throw new ProductsServiceError('No product target set for bundle ticket', 'INVALID');

	const product = {
		id: uuidV4(),
		price,
		name,
		description,
		type,
		maxQuantity: maxQuantity || null,
		admissionTier: admissionTier ?? null,
		eventId: type === 'upgrade' ? null : (eventId ?? null),
		targetProductId: type === 'upgrade' || type === 'bundle-ticket' ? (targetProductId ?? null) : null,
		promo: Boolean(promo),
		availableFrom: utcTimestamp(availableFrom),
		availableUntil: utcTimestamp(availableUntil),
		nextTierProductId: nextTierProductId ?? null,
		meta: sql.json(meta)
	};

	try {
		const [createdProduct] = (
			await sql<ProductRow[]>`
			INSERT INTO products ${sql(product)}
			RETURNING ${sql(productColumns)}, ${productScheduleColumns}
		`
		).map(convertPriceToNumber);

		return createdProduct;
	} catch (e) {
		throw new ProductsServiceError('Could not create product', 'DB_ERROR', e);
	}
}

export async function getProducts({ eventId, type }: { eventId?: string; type?: string } = {}): Promise<Product[]> {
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
		throw new ProductsServiceError('Could not query products', 'DB_ERROR', e);
	}
}

export async function getProduct(id: string): Promise<Product> {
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
		throw new ProductsServiceError('Could not query products', 'DB_ERROR', e);
	}

	if (!product) throw new ProductsServiceError('Product not found', 'NOT_FOUND');

	return product;
}

export async function updateProduct(id: string, updates: ProductUpdateInput & { updatedBy: string }): Promise<Product> {
	for (const u in updates) {
		// Update whitelist
		if (!['name', 'price', 'description', 'status', 'maxQuantity', 'availableFrom', 'availableUntil', 'nextTierProductId', 'meta', 'updatedBy'].includes(u))
			throw new ProductsServiceError('Invalid product data', 'INVALID');
	}

	if (Object.keys(updates).length === 1 && updates.updatedBy) throw new ProductsServiceError('Invalid product data', 'INVALID');

	const { availableFrom, availableUntil, ...fields } = updates;
	const values = {
		...fields,
		...(availableFrom !== undefined && { availableFrom: utcTimestamp(availableFrom) }),
		...(availableUntil !== undefined && { availableUntil: utcTimestamp(availableUntil) })
	};

	try {
		return await sql.begin(async tx => {
			const [prior] = await tx<ProductRow[]>`SELECT ${sql(productColumns)}, ${productScheduleColumns} FROM products WHERE id=${id} FOR UPDATE`;
			if (!prior) throw new ProductsServiceError('Product not found', 'NOT_FOUND');
			const candidate = { ...prior, ...updates };
			const { start, end } = getProductAvailability(candidate);
			if ((availableFrom !== undefined || availableUntil !== undefined) && start !== null && end !== null && start >= end) throw new ProductsServiceError('Invalid sale window', 'INVALID');
			if (updates.nextTierProductId?.toLowerCase() === id.toLowerCase()) throw new ProductsServiceError('Self-referencing product', 'INVALID');
			const [product] = (
				await tx<ProductRow[]>`
				UPDATE products
			SET ${sql(values)}, updated = now()
			WHERE id = ${id}
			RETURNING ${sql(productColumns)}, ${productScheduleColumns}
		`
			).map(convertPriceToNumber);
			return product;
		});
	} catch (e) {
		if (e instanceof ProductsServiceError) throw e;
		throw new ProductsServiceError('Could not update product', 'DB_ERROR', e);
	}
}
