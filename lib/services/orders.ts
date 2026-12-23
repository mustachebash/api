/**
 * Orders service handles all order operations and Braintree
 * @type {object}
 */
import type { Metadata } from '../utils/db.js';
import { ServiceError } from '../utils/service-error.js';
import { gateway } from '../utils/payments.js';
import jwt from 'jsonwebtoken';
import { randomUUID as uuidV4 } from 'node:crypto';
import log from '../utils/log.js';
import { sql } from '../utils/db.js';
import { buildGuestRecord, findOrCreateCustomer, guestName, type GuestInput } from '../utils/fulfillment.js';
import type { Guest } from './guests.js';
import type { TransactionSql } from 'postgres';
import { isUuid } from '../utils/type-guards.js';
import { checkoutGraceMs, getProductAvailability, productScheduleColumns, rollProductTier } from '../utils/availability.js';
import type { Product } from './products.js';
import type { Customer } from './customers.js';
import type { Transaction as ProcessorTransaction } from 'braintree';
import type { Promo } from './promos.js';
import { jwt as jwtConfig } from '../config.js';

const { orderSecret } = jwtConfig;

class OrdersServiceError extends ServiceError {}

export type Order = {
	id: string;
	amount: number;
	created: Date;
	customerId: string;
	promoId: string | null;
	parentOrderId: string | null;
	status: 'complete' | 'canceled' | 'transferred';
	meta: Metadata;
};

type OrderRow = Omit<Order, 'amount'> & { amount: string | null };

export type OrderWithItems = Order & {
	items: { productId: string; quantity: number }[];
	customerEmail?: string;
	customerFirstName?: string;
	customerLastName?: string;
};

type OrderRowWithItems = Omit<OrderWithItems, 'amount'> & { amount: string | null };

const orderColumns = ['id', 'amount', 'created', 'customer_id', 'promo_id', 'parent_order_id', 'status', 'meta'];

const aggregateOrderItems = sql`
	ARRAY_AGG(
		JSON_BUILD_OBJECT(
			'productId', i.product_id,
			'quantity', i.quantity
		)
	) as items
`;

const convertAmountToNumber = <T extends OrderRow>(order: T): Omit<T, 'amount'> & { amount: number } => ({
	...order,
	amount: Number(order.amount)
});

export async function getOrders({
	eventId,
	productId,
	status,
	limit,
	orderBy = 'created',
	sort = 'desc'
}: { eventId?: string; productId?: string; status?: string; limit?: number; orderBy?: string; sort?: 'asc' | 'desc' } = {}): Promise<OrderWithItems[]> {
	try {
		// Filter on a matching item without dropping other products from the order.
		let scope = sql`TRUE`;
		if (eventId) {
			scope = sql`
				EXISTS (
					SELECT 1 FROM order_items oi JOIN products p ON p.id = oi.product_id
					WHERE oi.order_id = o.id AND p.event_id = ${eventId}
				)
			`;
		} else if (productId) {
			scope = sql`
				EXISTS (
					SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.product_id = ${productId}
				)
			`;
		}
		const orders = await sql<OrderRowWithItems[]>`
			SELECT ${sql(orderColumns.map(c => `o.${c}`))},
			${eventId ? sql`c.email AS customer_email, c.first_name AS customer_first_name, c.last_name AS customer_last_name,` : sql``}
			${aggregateOrderItems}
			FROM orders o LEFT JOIN order_items i ON o.id = i.order_id
			${eventId ? sql`JOIN customers c ON o.customer_id = c.id` : sql``}
			WHERE ${scope}
			${status ? sql`AND o.status = ${status}` : sql``}
			GROUP BY o.id ${eventId ? sql`, c.id` : sql``}
			ORDER BY ${sql(`o.${orderBy}`)} ${sort === 'desc' ? sql`DESC` : sql`ASC`}
			${limit ? sql`LIMIT ${limit}` : sql``}
		`;
		return orders.map(convertAmountToNumber);
	} catch (e) {
		throw new OrdersServiceError('Could not query orders', 'DB_ERROR', e);
	}
}

export type OrderInput = {
	paymentMethodNonce: string;
	deviceData?: string;

	cart: {
		productId: string;
		quantity: number;
	}[];

	customer: {
		firstName: string;
		lastName: string;
		email: string;
	};

	promoId?: string;

	targetGuestId?: string;
	marketingOptIn?: boolean;
};
type CheckoutProduct = Pick<Product, 'id' | 'meta' | 'maxQuantity' | 'availableFrom' | 'availableUntil' | 'nextTierProductId'> & {
	price: string;
	targetProductId: string | null;
} & (
		| { type: 'ticket'; eventId: string; admissionTier: string }
		| { type: 'upgrade'; eventId: string | null; admissionTier: string }
		| { type: 'accomodation' | 'donation' | 'fee'; eventId: string | null; admissionTier: string | null }
	);
type BundleTicket = { id: string; targetProductId: string; eventId: string; admissionTier: string };

export type CheckoutResult = {
	order: { id: string; amount: number };
	transaction: { processorTransactionId: string };
	customer: Customer;
};

async function loadPromo(tx: TransactionSql, promoId: string, cart: OrderInput['cart']) {
	const [row] = await tx<
		{ type: Promo['type']; productId: string; productQuantity: number | null; price: string | null; flatDiscount: string | null; percentDiscount: string | null; maxUses: number | null }[]
	>`
		SELECT type, product_id, product_quantity, price, flat_discount, percent_discount, max_uses
		FROM promos WHERE id = ${promoId} AND status = 'active'
			AND (expiration IS NULL OR expiration > now() AT TIME ZONE 'UTC') FOR UPDATE
	`;
	if (!row || !cart.some(item => item.productId === row.productId)) throw new OrdersServiceError('Invalid promo code', 'INVALID');
	if (row.maxUses !== null) {
		const [{ uses }] = await tx<{ uses: number }[]>`SELECT count(*)::int as uses FROM orders WHERE promo_id=${promoId}`;
		if (uses >= row.maxUses) throw new OrdersServiceError('Promo code no longer available', 'GONE');
	}
	return row;
}

function priceInCents(price: string, promo?: Awaited<ReturnType<typeof loadPromo>>): number {
	const cents = Math.round(Number(price) * 100);
	if (!promo) return cents;
	if (promo.price !== null) return Math.round(Number(promo.price) * 100);
	if (promo.flatDiscount !== null) return Math.max(0, cents - Math.round(Number(promo.flatDiscount) * 100));
	return Math.round((cents * (100 - Number(promo.percentDiscount))) / 100);
}

async function issueAdmissions(tx: TransactionSql, quantity: number, input: GuestInput): Promise<void> {
	// Stay below the Postgres bind-parameter limit for large staff-issued bundles.
	const batchSize = 500;
	for (let offset = 0; offset < quantity; offset += batchSize) {
		const guests = Array.from({ length: Math.min(batchSize, quantity - offset) }, (_, i) => buildGuestRecord({ ...input, lastName: guestName(input.lastName, offset + i) }));
		await tx`INSERT INTO guests ${tx(guests)}`;
	}
}

async function prepareOrder(tx: TransactionSql, { cart, customer, promoId, targetGuestId }: OrderInput, checkoutTime: number) {
	const ids = cart.map(item => item.productId);
	// Lock the selected tiers and successors in a consistent order before counting committed sales.
	// Unlimited products can be purchased concurrently.
	await tx`
		WITH selected AS (SELECT * FROM products WHERE id IN ${tx(ids)} AND max_quantity > 0)
		SELECT id FROM products WHERE id IN (SELECT id FROM selected)
			OR id IN (SELECT next_tier_product_id FROM selected)
			OR id::text IN (SELECT lower(meta->>'nextTierProductId') FROM selected)
		ORDER BY id FOR NO KEY UPDATE
	`;
	const products = await tx<CheckoutProduct[]>`
		SELECT id, type, price, meta, max_quantity, event_id, admission_tier, target_product_id, ${productScheduleColumns}
		FROM products WHERE id IN ${tx(ids)} AND status = 'active' AND type <> 'bundle-ticket'
		ORDER BY id FOR SHARE
	`;
	if (products.length !== cart.length) throw new OrdersServiceError('Unavailable items in cart', 'GONE');
	const bundles = await tx<BundleTicket[]>`
		SELECT id, target_product_id, event_id, admission_tier FROM products
		WHERE type = 'bundle-ticket' AND target_product_id IN ${tx(ids)} AND status = 'active' ORDER BY id
	`;
	const promo = promoId ? await loadPromo(tx, promoId, cart) : undefined;

	if (targetGuestId && (products.length !== 1 || products[0].type !== 'upgrade')) throw new OrdersServiceError('Invalid upgrade', 'INVALID');
	const orderId = uuidV4();
	const items = cart.map(i => ({ ...i, orderId }));
	const admissions: { eventId: string; admissionTier: string; quantity: number }[] = [];
	let total = 0;
	for (const product of products) {
		const item = cart.find(i => i.productId === product.id);
		const { start, end } = getProductAvailability(product);
		if (!item || (start !== null && (start > checkoutTime || (end !== null && start >= end))) || (end !== null && checkoutTime >= end + checkoutGraceMs))
			throw new OrdersServiceError('Unavailable product', 'GONE');
		const { quantity } = item;
		const applied = promo?.productId === product.id ? promo : undefined;
		const limit = applied?.type === 'single-use' ? (applied.productQuantity ?? 1) : 4;
		if (quantity > limit) throw new OrdersServiceError('Purchase quantity exceeded', 'INVALID');
		const unit = priceInCents(product.price, applied);
		if (unit < 0 || (applied?.price != null && Number(applied.price) === 0)) throw new OrdersServiceError('Invalid price', 'INVALID');
		total += quantity * unit;
		if (product.type === 'ticket') admissions.push({ eventId: product.eventId, admissionTier: product.admissionTier, quantity });
		if (product.type === 'upgrade') {
			if (!targetGuestId || quantity !== 1) throw new OrdersServiceError('Missing upgrade target', 'INVALID');
			const [guest] = await tx<Pick<Guest, 'id' | 'admissionTier'>[]>`
				SELECT g.id, g.admission_tier FROM guests g
				JOIN products p ON p.id = ${product.targetProductId} AND g.event_id = p.event_id AND g.admission_tier = p.admission_tier
				WHERE g.id = ${targetGuestId} AND g.status = 'active' FOR UPDATE OF g
			`;
			if (!guest || guest.admissionTier === product.admissionTier || (guest.admissionTier === 'vip' && product.admissionTier === 'general'))
				throw new OrdersServiceError('Invalid upgrade', 'INVALID');
			await tx`UPDATE guests SET admission_tier=${product.admissionTier},updated=now() WHERE id=${guest.id}`;
		}
		for (const bundle of bundles.filter(b => b.targetProductId === product.id)) {
			items.push({ productId: bundle.id, quantity, orderId });
			admissions.push({ eventId: bundle.eventId, admissionTier: bundle.admissionTier, quantity });
		}
		if (product.maxQuantity !== null && product.maxQuantity > 0) {
			const [{ sold }] = await tx<{ sold: string }[]>`
				SELECT coalesce(sum(i.quantity), 0) AS sold FROM order_items i
				JOIN orders o ON o.id = i.order_id WHERE i.product_id = ${product.id} AND o.status <> 'canceled'
			`;
			// The final cart may cross the cap. Subsequent carts must see the new tier.
			if (Number(sold) + quantity >= product.maxQuantity) await rollProductTier(tx, product, 'quantity');
		}
	}
	if (!Number.isSafeInteger(total) || total <= 0) throw new OrdersServiceError('Invalid subtotal', 'INVALID');
	const buyer = await findOrCreateCustomer(tx, customer);
	const order = { id: orderId, customerId: buyer.id, status: 'complete', amount: total / 100, promoId: promoId ?? null };
	await tx`INSERT INTO orders ${tx(order)}`;
	await tx`INSERT INTO order_items ${tx(items)}`;
	for (const { quantity, eventId, admissionTier } of admissions)
		await issueAdmissions(tx, quantity, { firstName: buyer.firstName, lastName: buyer.lastName, createdReason: 'purchase', orderId, eventId, admissionTier });
	if (promoId && promo?.type === 'single-use') await tx`UPDATE promos SET status='claimed',updated=now() WHERE id=${promoId}`;
	return { order, buyer };
}

async function charge({ paymentMethodNonce, deviceData, customer, promoId }: OrderInput, dbCustomer: Customer, orderId: string, amount: number) {
	const normalizedEmail = customer.email.toLowerCase().trim();
	try {
		const response = await gateway.transaction.sale({
			// Get the amount to charge based on the product passed in
			amount: String(amount),
			paymentMethodNonce: paymentMethodNonce,
			...(deviceData && { deviceData }),
			customer: { firstName: customer.firstName.trim(), lastName: customer.lastName.trim(), email: normalizedEmail },

			customFields: {
				customer_id: dbCustomer.id,
				// Note that these use the raw user input values, and not what we have normalized in the DB
				primary_guest_name: `${customer.firstName} ${customer.lastName}`,
				primary_guest_email: customer.email,
				order_id: orderId,
				...(promoId && { promo_id: promoId })
			},
			options: {
				submitForSettlement: true
			}
		});

		if (!response.success) throw new OrdersServiceError('Payment declined', 'BRAINTREE_ERROR', response);
		return response.transaction;
	} catch (e) {
		if (e instanceof OrdersServiceError) throw e;
		throw new OrdersServiceError('Payment failed', 'BRAINTREE_ERROR', e);
	}
}

// The processor has already moved money. Isolate this last update so a malformed
// response cannot roll back the order, admissions or reversal.
async function recordProcessorResult(tx: TransactionSql, orderId: string, transactionId: string, result: ProcessorTransaction): Promise<void> {
	try {
		await tx.savepoint(async sp => {
			await sp`
				UPDATE transactions
				SET processor_transaction_id = ${result.id},
					processor_created_at = ${result.createdAt},
					amount = ${Number.isFinite(Number(result.amount)) ? Number(result.amount) : null}
				WHERE id = ${transactionId}
			`;
		});
	} catch (err) {
		log.error({ err, orderId, transactionId, processorTransactionId: result.id }, 'Payment needs reconciliation');
	}
}

export async function createOrder(input: OrderInput): Promise<CheckoutResult> {
	const checkoutTime = Date.now();
	let paid: CheckoutResult | undefined;
	try {
		return await sql.begin(async tx => {
			const { order, buyer } = await prepareOrder(tx, input, checkoutTime);
			const transactionId = uuidV4();
			await tx`INSERT INTO transactions (id,order_id,type,processor,amount) VALUES (${transactionId},${order.id},'sale','braintree',${order.amount})`;
			const sale = await charge(input, buyer, order.id, order.amount);
			paid = { order, customer: buyer, transaction: { processorTransactionId: sale.id } };
			await recordProcessorResult(tx, order.id, transactionId, sale);
			return paid;
		});
	} catch (e) {
		if (paid) {
			log.error({ err: e, orderId: paid.order.id, processorTransactionId: paid.transaction.processorTransactionId }, 'Charged order commit needs reconciliation');
			return paid;
		}
		if (e instanceof OrdersServiceError) throw e;
		throw new OrdersServiceError('Could not create order', 'DB_ERROR', e);
	}
}

export async function generateOrderToken(id: string): Promise<string> {
	let order: Order | undefined;
	try {
		[order] = (
			await sql<OrderRow[]>`
			SELECT ${sql(orderColumns)}
			FROM orders
			WHERE id = ${id}
		`
		).map(convertAmountToNumber);
	} catch (e) {
		throw new OrdersServiceError('Could not query orders', 'DB_ERROR', e);
	}

	if (!order) throw new OrdersServiceError('Order not found', 'NOT_FOUND');

	return jwt.sign(
		{
			iss: 'mustachebash',
			aud: 'tickets',
			iat: Math.round(order.created.getTime() / 1000),
			sub: id
		},
		orderSecret
	);
}

export function validateOrderToken(token: string): { sub: string } {
	try {
		const payload = jwt.verify(token, orderSecret, { issuer: 'mustachebash' });
		if (typeof payload === 'object' && isUuid(payload.sub)) return { sub: payload.sub };
		throw new Error('Missing order id');
	} catch (e) {
		throw new OrdersServiceError('Invalid order link', 'UNAUTHORIZED', e);
	}
}

export async function getOrder(id: string): Promise<OrderWithItems> {
	let order: OrderWithItems | undefined;
	try {
		[order] = (
			await sql<OrderRowWithItems[]>`
			SELECT
				${sql(orderColumns.map(c => `o.${c}`))},
				${aggregateOrderItems}
			FROM orders as o
			LEFT JOIN order_items as i
				ON o.id = i.order_id
			WHERE id = ${id}
			GROUP BY o.id
		`
		).map(convertAmountToNumber);
	} catch (e) {
		throw new OrdersServiceError('Could not query orders', 'DB_ERROR', e);
	}

	if (!order) throw new OrdersServiceError('Order not found', 'NOT_FOUND');

	return order;
}

export async function getOrderTransfers(id: string): Promise<Order[]> {
	let transfers: Order[];
	try {
		transfers = (
			await sql<OrderRow[]>`
			SELECT
				${sql(orderColumns.map(c => `o.${c}`))}
			FROM orders as o
			WHERE o.parent_order_id = ${id}
			GROUP BY o.id
		`
		).map(convertAmountToNumber);
	} catch (e) {
		throw new OrdersServiceError('Could not query orders', 'DB_ERROR', e);
	}

	return transfers;
}

type RefundOrder = {
	orderStatus: Order['status'];
	amount: string | null;
	transactionId: string | null;
	processor: string | null;
	processorTransactionId: string | null;
};

// Pre-stage the ledger entry so a constraint failure cannot follow an irreversible call.
async function reversePayment(tx: TransactionSql, order: RefundOrder, id: string): Promise<void> {
	const processorId = order.processorTransactionId;
	if (order.processor !== 'braintree' || !processorId || !order.transactionId) throw new OrdersServiceError('Missing processor', 'INVALID_PROCESSOR');
	let original: ProcessorTransaction;
	try {
		original = await gateway.transaction.find(processorId);
	} catch (e) {
		throw new OrdersServiceError('Could not look up payment', 'BRAINTREE_ERROR', e);
	}
	if (original.refundIds?.length || ['voided', 'refunded'].includes(original.status)) throw new OrdersServiceError('Payment already reversed', 'REFUND_NOT_ALLOWED');
	const type = ['settled', 'settling'].includes(original.status) ? 'refund' : 'void';
	const transactionId = uuidV4();
	await tx`
		INSERT INTO transactions (id, order_id, processor, parent_transaction_id, type, amount)
		VALUES (${transactionId}, ${id}, 'braintree', ${order.transactionId}, ${type}, ${order.amount})
	`;
	let reversal: ProcessorTransaction;
	try {
		const result = type === 'refund' ? await gateway.transaction.refund(processorId) : await gateway.transaction.void(processorId);
		if (!result.success) throw new OrdersServiceError('Order not refunded', 'BRAINTREE_ERROR', result);
		reversal = result.transaction;
	} catch (e) {
		if (e instanceof OrdersServiceError) throw e;
		throw new OrdersServiceError('Order not refunded', 'BRAINTREE_ERROR', e);
	}
	await recordProcessorResult(tx, id, transactionId, reversal);
}

export async function refundOrder(id: string): Promise<void> {
	try {
		await sql.begin(async tx => {
			const [order] = await tx<RefundOrder[]>`
				SELECT o.status AS order_status, o.amount, t.id AS transaction_id, t.processor, t.processor_transaction_id
				FROM orders o LEFT JOIN transactions t ON t.order_id = o.id AND t.type = 'sale'
				WHERE o.id = ${id} FOR UPDATE OF o
			`;
			if (!order) throw new OrdersServiceError('Order not found', 'NOT_FOUND');
			if (order.orderStatus !== 'complete') throw new OrdersServiceError('Order is not refundable', 'REFUND_NOT_ALLOWED');
			await tx`UPDATE orders SET status='canceled' WHERE id=${id}`;
			await tx`UPDATE guests SET status='archived',updated=now() WHERE order_id=${id}`;
			if (Number(order.amount) !== 0) await reversePayment(tx, order, id);
		});
	} catch (e) {
		if (e instanceof OrdersServiceError) throw e;
		throw new OrdersServiceError('Could not cancel order', 'DB_ERROR', e);
	}
}

export async function createCompOrder(tx: TransactionSql, promo: Promo): Promise<{ orderId: string; firstName: string; lastName: string; email: string }> {
	if (!promo.recipientEmail || !promo.recipientName || promo.type !== 'single-use' || promo.price !== 0) throw new OrdersServiceError('Invalid comp', 'INVALID');
	const [firstName, ...rest] = promo.recipientName.trim().split(' ');
	const lastName = rest.join(' ') || '-';
	try {
		const [product] = await tx<{ eventId: string | null; admissionTier: string | null }[]>`SELECT event_id,admission_tier FROM products WHERE id=${promo.productId}`;
		if (!product?.eventId || !product.admissionTier) throw new OrdersServiceError('No admission for comp', 'INVALID');
		const buyer = await findOrCreateCustomer(tx, { email: promo.recipientEmail, firstName, lastName });
		const orderId = uuidV4(),
			quantity = promo.productQuantity ?? 1;
		await tx`INSERT INTO orders (id,customer_id,status,amount,promo_id) VALUES (${orderId},${buyer.id},'complete',0,${promo.id})`;
		await tx`INSERT INTO order_items (order_id,product_id,quantity) VALUES (${orderId},${promo.productId},${quantity})`;
		const { eventId, admissionTier } = product;
		await issueAdmissions(tx, quantity, { firstName, lastName, createdReason: 'comp', orderId, eventId, admissionTier });
		await tx`UPDATE promos SET status='claimed',updated=now() WHERE id=${promo.id}`;
		return { orderId, firstName, lastName, email: promo.recipientEmail };
	} catch (e) {
		if (e instanceof OrdersServiceError) throw e;
		throw new OrdersServiceError('Could not create comp', 'DB_ERROR', e);
	}
}
