/**
 * Promos Service
 * Handles all promo actions
 * @type {Object}
 */
import type { Metadata } from '../utils/db.js';
import { ServiceError } from '../utils/service-error.js';
import type { TransactionSql } from 'postgres';
import { sql } from '../utils/db.js';
import { randomUUID as uuidV4 } from 'node:crypto';

class PromoServiceError extends ServiceError {}

export type PromoType = 'single-use' | 'coupon';
export type Promo = {
	id: string;
	created: Date;
	updated: Date;
	updatedBy: string | null;
	createdBy: string;
	price?: number;
	percentDiscount?: number;
	flatDiscount?: number;
	productId: string;
	productQuantity?: number;
	recipientName?: string;
	recipientEmail?: string;
	maxUses?: number;
	status: string;
	type: PromoType;
	meta: Metadata;
};

type PromoRow = Omit<Promo, 'price' | 'percentDiscount' | 'flatDiscount'> & {
	price: string | null;
	percentDiscount: string | null;
	flatDiscount: string | null;
};

const promoColumns = [
	'id',
	'created',
	'updated',
	'created_by',
	'updated_by',
	'price',
	'percent_discount',
	'flat_discount',
	'product_id',
	'product_quantity',
	'recipient_name',
	'recipient_email',
	'status',
	'type',
	'meta'
];

const convertPriceAndDiscountsToNumbers = ({ price, percentDiscount, flatDiscount, ...rest }: PromoRow): Promo => ({
	...rest,
	...(price !== undefined ? { price: Number(price) } : {}),
	...(percentDiscount !== undefined ? { percentDiscount: Number(percentDiscount) } : {}),
	...(flatDiscount !== undefined ? { flatDiscount: Number(flatDiscount) } : {})
});

export type PromoInput = {
	price?: number;
	flatDiscount?: number;
	percentDiscount?: number;
	type: PromoType;
	productId: string;
	productQuantity?: number;
	maxUses?: number;
	recipientName?: string;
	recipientEmail?: string;
	meta: Metadata;
	createdBy: string;
};
type PromoInsert = Omit<Promo, 'created' | 'updated' | 'updatedBy'>;
export async function createPromo(
	tx: TransactionSql,
	{ price, flatDiscount, percentDiscount, maxUses, type, productId, productQuantity = 1, recipientName, recipientEmail, meta, createdBy }: PromoInput
): Promise<Promo> {
	if (!productId || !type) throw new PromoServiceError('Missing promo data', 'INVALID');
	if (type === 'single-use') {
		if (typeof productQuantity !== 'number' || productQuantity < 1) throw new PromoServiceError('Invalid product quantity for single-use promo', 'INVALID');
		if (typeof price !== 'number') throw new PromoServiceError('Price must be a number', 'INVALID');
		if (!recipientName) throw new PromoServiceError('Single use promos require a recipient name', 'INVALID');
		if (price === 0 && !recipientEmail) throw new PromoServiceError('Comp promos (price 0) require a recipient email', 'INVALID');
	}

	const promo: PromoInsert = {
		id: uuidV4(),
		status: 'active',
		createdBy,
		productId,
		type,
		meta: {
			...meta
		}
	};

	if (type === 'single-use') {
		promo.price = price;
		promo.recipientName = recipientName;
		promo.productQuantity = productQuantity;
		if (recipientEmail) promo.recipientEmail = recipientEmail;
	}

	if (type === 'coupon') {
		if (percentDiscount) promo.percentDiscount = percentDiscount;
		if (flatDiscount) promo.flatDiscount = flatDiscount;
		if (maxUses !== undefined) promo.maxUses = maxUses;
	}

	try {
		const [createdPromo] = (
			await tx<PromoRow[]>`
			INSERT INTO promos ${sql({ ...promo, meta: sql.json(promo.meta) })}
			RETURNING ${sql(promoColumns)}
		`
		).map(convertPriceAndDiscountsToNumbers);

		return createdPromo;
	} catch (e) {
		throw new PromoServiceError('Could not create promo', 'DB_ERROR', e);
	}
}

export async function getPromos({ eventId }: { eventId?: string } = {}): Promise<Promo[]> {
	try {
		let promos;
		if (eventId) {
			promos = await sql<PromoRow[]>`
				SELECT ${sql(promoColumns.map(c => `p.${c}`))}
				FROM promos as p
				JOIN products as pr
					ON pr.id = p.product_id
				WHERE pr.event_id = ${eventId}
			`;
		} else {
			promos = await sql<PromoRow[]>`
				SELECT ${sql(promoColumns)}
				FROM promos
			`;
		}

		return promos.map(convertPriceAndDiscountsToNumbers);
	} catch (e) {
		throw new PromoServiceError('Could not query promos', 'DB_ERROR', e);
	}
}

export async function getPromo(id: string): Promise<Promo> {
	let promo;
	try {
		[promo] = (
			await sql<PromoRow[]>`
			SELECT ${sql(promoColumns)}
			FROM promos
			WHERE id = ${id}
		`
		).map(convertPriceAndDiscountsToNumbers);
	} catch (e) {
		throw new PromoServiceError('Could not query promos', 'DB_ERROR', e);
	}

	if (!promo) throw new PromoServiceError('Promo not found', 'NOT_FOUND');

	return promo;
}

export async function updatePromo(id: string, updates: Partial<Pick<Promo, 'recipientName' | 'price' | 'status' | 'meta'>> & { updatedBy: string }): Promise<Promo> {
	for (const u in updates) {
		// Update whitelist
		if (!['recipientName', 'price', 'status', 'meta', 'updatedBy'].includes(u)) throw new PromoServiceError('Invalid promo data', 'INVALID');
	}

	if (Object.keys(updates).length === 1 && updates.updatedBy) throw new PromoServiceError('Invalid promo data', 'INVALID');

	let promo;
	try {
		[promo] = (
			await sql<PromoRow[]>`
			UPDATE promos
			SET ${sql(updates)}, updated = now()
			WHERE id = ${id}
			RETURNING ${sql(promoColumns)}
		`
		).map(convertPriceAndDiscountsToNumbers);
	} catch (e) {
		throw new PromoServiceError('Could not update promo', 'DB_ERROR', e);
	}

	if (!promo) throw new PromoServiceError('Promo not found', 'NOT_FOUND');

	return promo;
}
