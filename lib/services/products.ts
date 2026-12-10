/**
 * Products Service
 * Handles all product actions
 * @type {Object}
 */
import { sql, type JSONValue } from '../utils/db.js';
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

type ProductTier = Pick<Product, 'id' | 'meta'> & { eventId: string | null; status: string | null };

function getNextTierProductId({ id, meta }: Pick<Product, 'id' | 'meta'>): string | null {
	const nextId = meta.nextTierProductId;
	if (typeof nextId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(nextId)) return null;

	const normalizedId = nextId.toLowerCase();
	return normalizedId === id ? null : normalizedId;
}

function getSaleEndTime({ meta }: Pick<Product, 'meta'>): number {
	return typeof meta.saleEndsAt === 'string' ? Date.parse(meta.saleEndsAt) : NaN;
}

export async function rollProductTier(product: Pick<Product, 'id' | 'meta'>, trigger: 'quantity' | 'time'): Promise<ProductTier | undefined> {
	const nextId = getNextTierProductId(product);

	return sql.begin(async tx => {
		// Lock both rows in a consistent order so checkout and the scheduler can roll the same tier safely.
		const tiers = await tx<ProductTier[]>`
			SELECT id, event_id, status, meta
			FROM products
			WHERE id IN (${product.id}, ${nextId})
			ORDER BY id
			FOR UPDATE
		`;
		const current = tiers.find(tier => tier.id === product.id);
		const next = tiers.find(tier => tier.id === nextId);
		if (!current || getNextTierProductId(current) !== nextId) return;
		if (trigger === 'time') {
			if (!(getSaleEndTime(current) <= Date.now()) || !next || next.eventId !== current.eventId) return;
			// Another request may have advanced this tier while we waited for the lock.
			if (current.status === 'archived') return next;
			if (next.status !== 'inactive' && next.status !== 'active') return;
		}
		if (current.status !== 'active') return;

		await tx`
			UPDATE products
			SET status = 'archived', updated = now()
			WHERE id = ${current.id}
		`;

		if (next) {
			await tx`
				UPDATE products
				SET status = 'active', updated = now()
				WHERE id = ${next.id}
			`;

			if (current.eventId) {
				await tx`
					UPDATE events
					SET meta = jsonb_set(meta, '{currentTicket}', to_jsonb(${next.id}::text))
					WHERE id = ${current.eventId}
					${trigger === 'time' ? tx`AND (meta->>'currentTicket' IS NULL OR meta->>'currentTicket' = ${current.id})` : tx``}
				`;
			}
		}

		return next;
	});
}

export async function syncTimedProductRollovers(eventId?: string): Promise<void> {
	const candidates = await sql<ProductTier[]>`
		SELECT id, event_id, status, meta
		FROM products
		WHERE status = 'active'
			AND meta ? 'saleEndsAt'
			AND meta ? 'nextTierProductId'
			${eventId ? sql`AND event_id = ${eventId}` : sql``}
	`;

	const now = Date.now();
	const due = candidates
		.map(product => ({ product, saleEndTime: getSaleEndTime(product) }))
		.filter(({ saleEndTime }) => saleEndTime <= now)
		.sort((a, b) => a.saleEndTime - b.saleEndTime);

	for (const { product } of due) {
		let current: ProductTier | undefined = product;
		const visited = new Set<string>();
		// Catch up if the API was offline past multiple cutoffs.
		while (current && getSaleEndTime(current) <= now && getNextTierProductId(current) && !visited.has(current.id)) {
			visited.add(current.id);
			current = await rollProductTier(current, 'time');
		}
	}
}

export async function createProduct({ price, name, description, type, maxQuantity, eventId, admissionTier, targetProductId, promo, meta }: Omit<Product, 'id'>) {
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
			INSERT INTO products ${sql({ ...product, meta: sql.json(product.meta as JSONValue) })}
			RETURNING ${sql(productColumns)}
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
			SELECT ${sql(productColumns)}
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
			SELECT ${sql(productColumns)}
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
		if (!['name', 'price', 'description', 'status', 'maxQuantity', 'meta', 'updatedBy'].includes(u)) throw new ProductsServiceError('Invalid product data', 'INVALID');
	}

	if (Object.keys(updates).length === 1 && updates.updatedBy) throw new ProductsServiceError('Invalid product data', 'INVALID');

	let product;
	try {
		[product] = (
			await sql<ProductRow[]>`
			UPDATE products
			SET ${sql(updates)}, updated = now()
			WHERE id = ${id}
			RETURNING ${sql(productColumns)}
		`
		).map(convertPriceToNumber);
	} catch (e) {
		throw new ProductsServiceError('Could not update product', 'UNKNOWN', e);
	}

	if (!product) throw new ProductsServiceError('product not found', 'NOT_FOUND');

	return product;
}
