/**
 * Orders service handles all order operations and Braintree
 * @type {object}
 */
import braintree from 'braintree';
import jwt from 'jsonwebtoken';
import { v4 as uuidV4 } from 'uuid';
import log from '../utils/log.js';
import { sql } from '../utils/db.js';
import { createGuest, updateGuest, type Guest } from '../services/guests.js';
import { getProduct, type Product } from '../services/products.js';
import type { Customer } from '../services/customers.js';
import type { Transaction } from '../services/transactions.js';
import type { Promo } from '../services/promos.js';
import { braintree as btConfig, jwt as jwtConfig } from '../config.js';

const { orderSecret } = jwtConfig;

const gateway = new braintree.BraintreeGateway({
	environment: braintree.Environment[btConfig.environment as keyof typeof braintree.Environment],
	merchantId: btConfig.merchantId!,
	publicKey: btConfig.publicKey!,
	privateKey: btConfig.privateKey!
});

class OrdersServiceError extends Error {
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

export type Order = {
	id: string;
	amount: number;
	created: Date;
	customerId: string;
	promoId: string | null;
	parentOrderId: string | null;
	status: 'complete' | 'canceled' | 'transferred';
	meta: Record<string, unknown>;
};

type OrderRow = Omit<Order, 'amount'> & { amount: string };

type OrderWithItems = Order & {
	items: { productId: string; quantity: number }[];
	customerEmail?: string;
	customerFirstName?: string;
	customerLastName?: string;
};

type OrderRowWithItems = Omit<OrderWithItems, 'amount'> & { amount: string };

const orderColumns = ['id', 'amount', 'created', 'customer_id', 'promo_id', 'parent_order_id', 'status', 'meta'];

const aggregateOrderItems = sql`
	ARRAY_AGG(
		JSON_BUILD_OBJECT(
			'productId', i.product_id,
			'quantity', i.quantity
		)
	) as items
`;

const convertAmountToNumber = <T extends OrderRow>(o: T) => {
	const { amount, ...order } = o;
	return { ...order, amount: Number(amount) };
};

export async function getOrders({
	eventId,
	productId,
	status,
	limit,
	orderBy = 'created',
	sort = 'desc'
}: { eventId?: string; productId?: string; status?: string; limit?: number; orderBy?: string; sort?: 'asc' | 'desc' } = {}): Promise<OrderWithItems[]> {
	try {
		let orders: OrderRowWithItems[];
		if (eventId) {
			orders = await sql<OrderRowWithItems[]>`
				WITH FilteredOrders AS (
					SELECT o.id
					FROM orders as o
					LEFT JOIN order_items as i
						ON o.id = i.order_id
					LEFT JOIN products as p
						ON i.product_id = p.id
					WHERE p.event_id = ${eventId}
					GROUP BY o.id
				)
				SELECT
					${sql(orderColumns.map(c => `o.${c}`))},
					c.email as customer_email,
					c.first_name as customer_first_name,
					c.last_name as customer_last_name,
					${aggregateOrderItems}
				FROM orders as o
				LEFT JOIN order_items as i
					ON o.id = i.order_id
				LEFT JOIN customers as c
					ON o.customer_id = c.id
				WHERE o.id IN (SELECT id FROM FilteredOrders)
				${status ? sql`AND o.status = ${status}` : sql``}
				GROUP BY o.id, customer_email, customer_first_name, customer_last_name
				ORDER BY ${sql(`o.${orderBy}`)} ${sort === 'desc' ? sql`desc` : sql`asc`}
				${limit && Number(limit) ? sql`LIMIT ${limit}` : sql``}
			`;
		} else if (productId) {
			orders = await sql<OrderRowWithItems[]>`
				WITH FilteredOrders AS (
					SELECT o.id
					FROM orders as o
					LEFT JOIN order_items as i
						ON o.id = i.order_id
					WHERE i.product_id = ${productId}
					GROUP BY o.id
				)
				SELECT
					${sql(orderColumns.map(c => `o.${c}`))},
					${aggregateOrderItems}
				FROM orders as o
				LEFT JOIN order_items as i
					ON o.id = i.order_id
				WHERE o.id IN (SELECT id FROM FilteredOrders)
				${status ? sql`AND o.status = ${status}` : sql``}
				GROUP BY o.id
				ORDER BY ${sql(`o.${orderBy}`)} ${sort === 'desc' ? sql`desc` : sql`asc`}
				${limit && Number(limit) ? sql`LIMIT ${limit}` : sql``}
			`;
		} else {
			orders = await sql<OrderRowWithItems[]>`
				SELECT
					${sql(orderColumns.map(c => `o.${c}`))},
					${aggregateOrderItems}
				FROM orders as o
				LEFT JOIN order_items as i
					ON o.id = i.order_id
				WHERE 1 = 1
				${status ? sql`AND o.status = ${status}` : sql``}
				GROUP BY o.id
				ORDER BY ${sql(`o.${orderBy}`)} ${sort === 'desc' ? sql`desc` : sql`asc`}
				${limit && Number(limit) ? sql`LIMIT ${limit}` : sql``}
			`;
		}

		// https://github.com/porsager/postgres#numbers-bigint-numeric
		return orders.map(convertAmountToNumber);
	} catch (e) {
		throw new OrdersServiceError('Could not query orders', 'UNKNOWN', e);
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
};
export async function createOrder({ paymentMethodNonce, deviceData, cart = [], customer, promoId, targetGuestId }: OrderInput) {
	// First do some validation
	if (!cart.length || !paymentMethodNonce || !customer?.firstName || !customer.lastName || !customer.email) throw new OrdersServiceError('Invalid payment parameters', 'INVALID');

	const products = (
		await sql<(Omit<Product, 'price'> & { price: string; totalSold: string })[]>`
		SELECT p.*, COALESCE(SUM(oi.quantity), 0) as total_sold
		FROM products as p
		LEFT JOIN order_items as oi
			ON p.id = oi.product_id
		WHERE p.id in ${sql(cart.map(i => i.productId))}
		AND status = 'active'
		AND (NOT (p.meta ? 'saleStartsAt') OR now() >= (p.meta->>'saleStartsAt')::timestamptz)
		AND (NOT (p.meta ? 'saleEndsAt') OR now() < (p.meta->>'saleEndsAt')::timestamptz)
		GROUP BY 1
	`
	).map(p => ({
		...p,
		price: Number(p.price),
		totalSold: Number(p.totalSold)
	}));

	// Fetch all matching bundled products - for now it's just tickets
	const bundledProducts = (
		await sql<Product[]>`
		SELECT p.*
		FROM products as p
		WHERE p.type = 'bundle-ticket'
		AND p.target_product_id in ${sql(products.map(i => i.id))}
		AND status = 'active'
	`
	).map(p => ({
		...p,
		...(typeof p.price === 'string' ? { price: Number(p.price) } : {})
	}));

	let promo: Promo | undefined;
	if (promoId) {
		[promo] = (
			await sql<Promo[]>`
			SELECT *
			FROM promos
			WHERE id = ${promoId}
			AND status = 'active'
		`
		).map(p => ({
			...p,
			...(typeof p.price === 'string' ? { price: Number(p.price) } : {}),
			...(typeof p.percentDiscount === 'string' ? { percentDiscount: Number(p.percentDiscount) } : {}),
			...(typeof p.flatDiscount === 'string' ? { flatDiscount: Number(p.flatDiscount) } : {})
		}));

		const [promoUses] = (
			await sql<{ promoUses: number }[]>`
			SELECT count(id) as promo_uses
			FROM orders
			WHERE promo_id = ${promoId}
		`
		).map(pu => pu.promoUses);

		if (!promo) throw new OrdersServiceError('Invalid promo code', 'INVALID');
		if (typeof promo.maxUses === 'number' && promo.maxUses <= promoUses) throw new OrdersServiceError('Promo code no longer available', 'GONE');
	}

	// targetGuestId is actually what the user sees as a "ticket", so the 1:1 restriction remains valid per upgrade product, however
	// the API should maybe allow for an array of objects mapping guestIds to upgrade productIds so a user may upgrade multiple tickets at once
	let targetGuest: Guest | undefined;
	if (targetGuestId) {
		if (products.length !== 1 || products[0].type !== 'upgrade') throw new OrdersServiceError('Missing/incorrect Upgrade Product', 'INVALID');

		[targetGuest] = await sql<Guest[]>`
			SELECT *
			FROM guests
			WHERE id = ${targetGuestId}
		`;

		if (!targetGuest || targetGuest.status !== 'active') throw new OrdersServiceError('Invalid target guest', 'INVALID');
	}

	// Ensure we have the all the products attempting to be purchased
	// For now, use a slug of `GONE` since this should only occur when a product has become inactive since page load
	// if(!products.length || products.length !== cart.length) throw new OrdersServiceError('Empty/Invalid items in cart', 'INVALID');
	if (!products.length || products.length !== cart.length) throw new OrdersServiceError('Unavailable items in cart', 'GONE');

	const productsToArchive: { id: string; eventId?: string; nextTierProductId: string | null }[] = [];
	const orderDetails = cart.map(i => {
		const product = products.find(p => p.id === i.productId);
		if (!product) throw new OrdersServiceError('Unavailable items in cart', 'GONE');
		const bundledProduct = bundledProducts.find(p => p.targetProductId === i.productId);

		// The storefront offers at most four per product; single-use promos can explicitly grant a larger bundle.
		if (i.quantity > 4 && !(promo?.type === 'single-use' && promo.productId === i.productId && (promo.productQuantity ?? 0) >= i.quantity)) {
			throw new OrdersServiceError('Purchase quantity exceeded', 'INVALID');
		}

		// Special promo quantity check
		if (promo && promo.productId === i.productId && promo.type === 'single-use' && promo.productQuantity != null && promo.productQuantity < i.quantity)
			throw new OrdersServiceError('Promo quantity exceeded', 'INVALID');

		// Special upgrade quantity check
		if (targetGuest && (targetGuest.admissionTier === product.admissionTier || i.quantity > 1)) throw new OrdersServiceError('Upgrade quantity exceeded', 'INVALID');

		if (typeof product.maxQuantity === 'number' && product.maxQuantity > 0) {
			// So long as the product was active at start, don't worry if this individual order goes over the max
			// This minimizes the amount of customers who are buying and get failed orders
			// if(remaining < i.quantity) throw new OrdersServiceError('Purchase exceeds remaining quantity', 'INVALID');

			const totalSold = product.totalSold + i.quantity;

			if (totalSold >= product.maxQuantity) {
				productsToArchive.push({
					id: product.id,
					eventId: product.eventId,
					nextTierProductId: typeof product.meta.nextTierProductId === 'string' ? product.meta.nextTierProductId : null
				});
			}
		}

		return {
			...i,
			product,
			bundledProduct
		};
	});

	// Do some janky non-transactional tier rolling for now
	try {
		for (const pta of productsToArchive) {
			await sql`
				UPDATE products
				SET status = 'archived', updated = now()
				WHERE id = ${pta.id}
			`;

			if (pta.nextTierProductId) {
				await sql`
					UPDATE products
					SET status = 'active', updated = now()
					WHERE id = ${pta.nextTierProductId}
				`;

				await sql`
					UPDATE events
					SET meta = jsonb_set(meta, '{currentTicket}', ${pta.nextTierProductId})
					WHERE id = ${pta.eventId ?? null}
				`;
			}
		}
	} catch (e) {
		log.error(e, 'Failed to archive sold out products');
	}

	const productSubtotal = orderDetails
		.map(i => {
			// Default to product price
			let itemPrice = i.product.price;

			// Overwrite/adjust amount if there's a promo that matches
			// single-use quantity checks are done in the initial order mapping
			if (promo && promo.productId === i.product.id) {
				// If we've set a price, that price always applies to each product regardless of quantity
				if (promo.price) {
					itemPrice = promo.price;
				}

				// If there's a percent discount
				if (promo.flatDiscount && promo.type === 'coupon') {
					itemPrice = i.product.price - promo.flatDiscount;
					// Round to 2 decimal places
					itemPrice = Math.round(itemPrice * 100) / 100;
				}

				// If there's a percent discount
				if (promo.percentDiscount && promo.type === 'coupon') {
					itemPrice = i.product.price - i.product.price * (promo.percentDiscount / 100);
					// Round to 2 decimal places
					itemPrice = Math.round(itemPrice * 100) / 100;
				}
			}

			return Number(i.quantity) * itemPrice;
		})
		.reduce((tot, cur) => tot + cur, 0);

	// We don't sell things for free - if this is 0, there's a bad purchase attempt
	if (productSubtotal === 0) throw new OrdersServiceError('Empty/Invalid items in cart', 'INVALID');

	// This probably doesn't need a remapping anymore?
	// Leaving because this is explicit about mapping the subtotal to the total charged
	const amount = productSubtotal;

	// Find or insert a customer record immediately before attempting charge
	const normalizedEmail = customer.email.toLowerCase().trim();
	let dbCustomer: Customer;
	[dbCustomer] = await sql<Customer[]>`
		SELECT *
		FROM customers
		WHERE email = ${normalizedEmail}
	`;

	if (!dbCustomer) {
		const newCustomer = {
			id: uuidV4(),
			firstName: customer.firstName.trim(),
			lastName: customer.lastName.trim(),
			email: normalizedEmail
		};

		[dbCustomer] = await sql<Customer[]>`
			INSERT INTO customers ${sql(newCustomer)}
			RETURNING *
		`;
	}

	const orderId = uuidV4();
	const response = await gateway.transaction.sale({
		// Get the amount to charge based on the product passed in
		amount: String(amount),
		paymentMethodNonce: paymentMethodNonce,
		...(deviceData && { deviceData }),
		customer: { firstName: customer.firstName.trim(), lastName: customer.lastName.trim(), email: normalizedEmail },
		// TODO: include the product ids and quantities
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

	// Payment order errored - try again
	if (!response.success) {
		throw new OrdersServiceError(`Order error: "${response.message}"`, 'UNKNOWN', response);
	}

	const braintreeTransaction = response.transaction,
		btAmount = Number(braintreeTransaction.amount);

	// Package the order, order_item, and transaction objects
	const order = {
		id: orderId,
		customerId: dbCustomer.id,
		status: 'complete',
		amount,
		...(promoId && promo ? { promoId } : {})
	};

	const orderItems = cart.map(i => ({
		productId: i.productId,
		quantity: i.quantity,
		orderId
	}));

	// Also add bundled products
	orderDetails.forEach(i => {
		if (i.bundledProduct) {
			orderItems.push({
				productId: i.bundledProduct.id,
				quantity: i.quantity,
				orderId
			});
		}
	});

	const transaction = {
		id: uuidV4(),
		amount: !Number.isNaN(btAmount) ? btAmount : null,
		processor: 'braintree',
		processorTransactionId: braintreeTransaction.id,
		processorCreatedAt: braintreeTransaction.createdAt,
		type: 'sale',
		orderId
	};

	// If a promo was used, mark it as claimed
	if (promoId && promo) {
		if (promo.type === 'single-use') {
			await sql`
				UPDATE promos
				SET status = 'claimed', updated = now()
				WHERE id = ${promoId}
			`;
		}
	}

	// Write the order to the DB (transaction needed?)
	try {
		await sql`
			INSERT INTO orders ${sql(order)}
		`;
		await sql`
			INSERT INTO order_items ${sql(orderItems)}
		`;
		await sql`
			INSERT INTO transactions ${sql(transaction)}
		`;
	} catch (e) {
		// Don't let this write fail the response - the customer has been charged at this point
		log.error(e, 'Error writing order/order items/transactions to DB');
	}

	// Write a guest with the purchaser's name to the DB
	orderDetails.forEach(i => {
		if (i.product.type === 'ticket' && i.product.eventId && i.product.admissionTier) {
			const { eventId, admissionTier } = i.product;
			for (let j = 0; j < i.quantity; j++) {
				(async () => {
					try {
						await createGuest({
							firstName: dbCustomer.firstName,
							lastName: dbCustomer.lastName + (j > 0 ? ` Guest ${j}` : ''),
							createdReason: 'purchase',
							eventId,
							orderId,
							admissionTier
						});
					} catch (e) {
						log.error(e, 'Error creating guest');
					}
				})();
			}
		} else if (i.product.type === 'upgrade' && targetGuest && i.product.admissionTier) {
			for (let j = 0; j < i.quantity; j++) {
				(async () => {
					try {
						await updateGuest(targetGuest.id, {
							admissionTier: i.product.admissionTier
						});
					} catch (e) {
						log.error(e, 'Error creating guest');
					}
				})();
			}
		}

		// Handle bundled tickets
		if (i.bundledProduct?.type === 'bundle-ticket' && i.bundledProduct.eventId && i.bundledProduct.admissionTier) {
			const { eventId, admissionTier } = i.bundledProduct;
			for (let j = 0; j < i.quantity; j++) {
				(async () => {
					try {
						await createGuest({
							firstName: dbCustomer.firstName,
							lastName: dbCustomer.lastName + (j > 0 ? ` Guest ${j}` : ''),
							createdReason: 'purchase',
							eventId,
							orderId,
							admissionTier
						});
					} catch (e) {
						log.error(e, 'Error creating guest');
					}
				})();
			}
		}
	});

	return {
		order,
		transaction,
		customer: dbCustomer
	};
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
		throw new OrdersServiceError('Could not query orders', 'UNKNOWN', e);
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

export type OrderToken = {
	iss: string;
	aud: string;
	iat: number;
	sub: string;
};

export function validateOrderToken(token: string): OrderToken {
	return jwt.verify(token, orderSecret, { issuer: 'mustachebash' }) as OrderToken;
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
		throw new OrdersServiceError('Could not query orders', 'UNKNOWN', e);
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
		throw new OrdersServiceError('Could not query orders', 'UNKNOWN', e);
	}

	return transfers;
}

// Full order refund
export async function refundOrder(id: string): Promise<void> {
	let order;
	try {
		[order] = await sql`
			SELECT
				o.status AS order_status,
				o.amount,
				t.id AS transaction_id,
				t.type AS transaction_type,
				t.processor_transaction_id,
				processor,
				t.parent_transaction_id
			FROM orders AS o
			LEFT JOIN transactions AS t
				ON o.id = t.order_id
			WHERE
				o.id = ${id};
		`;
	} catch (e) {
		throw new OrdersServiceError('Could not query orders', 'UNKNOWN', e);
	}

	if (!order) throw new OrdersServiceError('Order not found', 'NOT_FOUND');
	if (order.orderStatus !== 'complete') throw new OrdersServiceError(`Cannot refund order with status: ${order.orderStatus}`, 'REFUND_NOT_ALLOWED');

	// Zero-amount orders (comps) have no Braintree transaction — skip the processor step and just cancel
	if (Number(order.amount) === 0) {
		try {
			await Promise.all([
				sql`
					UPDATE orders
					SET status = 'canceled'
					WHERE id = ${id}
				`,
				sql`
					UPDATE guests
					SET status = 'archived', updated = now()
					WHERE order_id = ${id}
				`
			]);
		} catch (e) {
			throw new OrdersServiceError('Order cancellation failed', 'UNKNOWN', e);
		}
		return;
	}

	let newTransaction: Pick<Transaction, 'id' | 'orderId' | 'processor' | 'parentTransactionId' | 'type' | 'processorTransactionId' | 'amount'> & { processorCreatedAt: string };

	if (order.processor === 'braintree') {
		let processorResponse;
		let type: 'refund' | 'void';
		try {
			const { status: processorStatus } = await gateway.transaction.find(order.processorTransactionId);

			if (['settled', 'settling'].includes(processorStatus)) {
				processorResponse = await gateway.transaction.refund(order.processorTransactionId);
				type = 'refund';
			} else {
				processorResponse = await gateway.transaction.void(order.processorTransactionId);
				type = 'void';
			}
		} catch (e) {
			throw new OrdersServiceError('Order not refunded', 'BRAINTREE_ERROR', e);
		}

		// Sometimes the call is successful but the refund is not
		if (!processorResponse.success) throw new OrdersServiceError('Order not refunded', 'BRAINTREE_ERROR', processorResponse);

		newTransaction = {
			id: uuidV4(),
			orderId: id,
			processor: order.processor,
			parentTransactionId: order.transactionId,
			type,
			processorTransactionId: processorResponse.transaction.id,
			processorCreatedAt: processorResponse.transaction.createdAt,
			amount: Number(processorResponse.transaction.amount)
		};
	} else {
		throw new OrdersServiceError('Order not refunded', 'INVALID_PROCESSOR');
	}

	// Mark the order as canceled in our system, archive the guests
	try {
		await Promise.all([
			sql`
				INSERT INTO transactions ${sql(newTransaction)}
			`,
			sql`
				UPDATE orders
				SET status = 'canceled'
				WHERE id = ${id}
			`,
			sql`
				UPDATE guests
				SET status = 'archived', updated = now()
				WHERE order_id = ${id}
			`
		]);
	} catch (e) {
		throw new OrdersServiceError('Order voiding failed', 'UNKNOWN', e);
	}
}

export async function createCompOrder({ promo }: { promo: Promo }): Promise<{ orderId: string; orderToken: string }> {
	if (!promo.recipientEmail || !promo.recipientName) throw new OrdersServiceError('Comp order requires recipientEmail and recipientName on promo', 'INVALID');

	const nameParts = promo.recipientName.trim().split(' ');
	const firstName = nameParts[0];
	const lastName = nameParts.slice(1).join(' ') || '-';

	const normalizedEmail = promo.recipientEmail.toLowerCase().trim();
	let dbCustomer: Customer;
	[dbCustomer] = await sql<Customer[]>`
		SELECT *
		FROM customers
		WHERE email = ${normalizedEmail}
	`;

	if (!dbCustomer) {
		const newCustomer = {
			id: uuidV4(),
			firstName,
			lastName,
			email: normalizedEmail
		};
		[dbCustomer] = await sql<Customer[]>`
			INSERT INTO customers ${sql(newCustomer)}
			RETURNING *
		`;
	}

	const orderId = uuidV4();
	const order = {
		id: orderId,
		customerId: dbCustomer.id,
		status: 'complete',
		amount: 0,
		promoId: promo.id
	};

	const orderItem = {
		orderId,
		productId: promo.productId,
		quantity: promo.productQuantity ?? 1
	};

	await sql`INSERT INTO orders ${sql(order)}`;
	await sql`INSERT INTO order_items ${sql(orderItem)}`;

	const product = await getProduct(promo.productId);

	const { eventId, admissionTier } = product;
	const quantity = promo.productQuantity ?? 1;
	for (let j = 0; j < quantity && eventId && admissionTier; j++) {
		try {
			await createGuest({
				firstName,
				lastName: lastName + (j > 0 ? ` Guest ${j}` : ''),
				createdReason: 'comp',
				orderId,
				eventId,
				admissionTier
			});
		} catch (e) {
			log.error(e, 'Error creating comp guest');
		}
	}

	await sql`
		UPDATE promos
		SET status = 'claimed', updated = now()
		WHERE id = ${promo.id}
	`;

	const orderToken = await generateOrderToken(orderId);

	return { orderId, orderToken };
}
