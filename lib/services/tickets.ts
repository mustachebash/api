/**
 * Guests Service
 * Handles all guest/ticket actions
 * @type {Object}
 */
import { v4 as uuidV4 } from 'uuid';
import { buildGuestRecord } from '../services/guests.js';
import { sql, type JSONValue } from '../utils/db.js';

export class TicketsServiceError extends Error {
	code: string;
	context?: unknown;

	constructor(message = 'An unknown error occured', code = 'UNKNOWN', context?: unknown) {
		super(message);

		this.name = this.constructor.name;
		this.code = code;
		this.context = context;

		Error.captureStackTrace(this, this.constructor);
	}
}

export type Ticket = {
	id: string;
	admissionTier: string;
	eventId: string;
	eventName: string;
	eventDate: Date;
	status: string;
	firstName: string;
	lastName: string;
	qrPayload: string;
};

export type CustomerTicket = {
	id: string;
	customerId: string;
	orderId: string;
	orderCreated: Date;
	admissionTier: string;
	status: string;
	checkInTime: Date | null;
	eventId: string;
	eventName: string;
	eventDate: Date;
	upgradeProductId: string | null;
	upgradePrice: number | null;
	upgradeName: string | null;
	qrPayload: string;
};

export type CustomerAccommodation = {
	customerId: string;
	orderId: string;
	orderCreated: Date;
	productName: string;
	eventId: string;
	eventName: string;
	eventDate: Date;
};

export type TicketInspection = {
	id: string;
	firstName: string;
	lastName: string;
	created: Date;
	status: string;
	orderId: string;
	createdReason?: string;
	admissionTier: string;
	checkInTime: Date | null;
	eventId: string;
	eventName: string;
	eventDate: Date;
	eventStatus: string;
};

// For now, ticket "seed" is fine to be used as plaintext since we can use it as
// a revokable identifier, but are not rolling "live" tickets this year
// ie, we aren't seeding a TOTP with it, and therefore it does not need to be a secret value.
// This keeps the QR payload very short, and much quicker for scanning (both ease of reading and input time)
function generateQRPayload(ticketSeed: string) {
	return ticketSeed;
}

export async function getOrderTickets(orderId: string): Promise<Ticket[]> {
	let guests;
	try {
		guests = await sql`
			SELECT
				g.id,
				g.admission_tier,
				e.id as event_id,
				e.name as event_name,
				e.date as event_date,
				g.ticket_seed,
				g.status,
				g.first_name,
				g.last_name
			FROM guests as g
			LEFT JOIN events as e
				ON e.id = g.event_id
			WHERE g.order_id = ${orderId}
		`;
	} catch (e) {
		throw new TicketsServiceError('Could not query guests for order', 'UNKNOWN', e);
	}

	// Inject the QR Codes
	const tickets = [];
	for (const guest of guests) {
		const qrPayload = generateQRPayload(guest.ticketSeed);

		tickets.push({
			id: guest.id,
			admissionTier: guest.admissionTier,
			eventId: guest.eventId,
			eventName: guest.eventName,
			eventDate: guest.eventDate,
			status: guest.status,
			firstName: guest.firstName,
			lastName: guest.lastName,
			qrPayload
		});
	}

	return tickets;
}

export async function getCustomerActiveTicketsByOrderId(orderId: string): Promise<CustomerTicket[]> {
	let rows;
	try {
		rows = await sql`
			SELECT DISTINCT
				o.created AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles' as order_created,
				o.customer_id,
				g.id as guest_id,
				g.status as guest_status,
				g.check_in_time as guest_check_in_time,
				g.admission_tier as guest_admission_tier,
				g.ticket_seed as guest_ticket_seed,
				g.order_id as guest_order_id,
				e.id as event_id,
				e.name as event_name,
				e.date AT TIME ZONE 'UTC' event_date,
				up.id as upgrade_product_id,
				up.price as upgrade_price,
				up.name as upgrade_name
			FROM orders o
			LEFT JOIN guests as g
				on g.order_id = o.id
			LEFT JOIN events as e
				on g.event_id = e.id
			LEFT JOIN order_items as oi
				on oi.order_id = o.id
				and (select event_id from products where id = oi.product_id) = g.event_id
			LEFT JOIN products as p
				on oi.product_id = p.id
				and p.admission_tier = g.admission_tier
				and g.event_id = p.event_id
			LEFT JOIN products as up
				on oi.product_id = up.target_product_id
				and up.status = 'active'
				and up.type = 'upgrade'
			WHERE o.customer_id = (
					SELECT customer_id
					FROM orders
					WHERE id = ${orderId}
				)
			AND g.status <> 'archived'
			AND e.status = 'active'
		`;

		// Inject the QR Codes
		const tickets = [];
		for (const row of rows) {
			const qrPayload = generateQRPayload(row.guestTicketSeed);

			tickets.push({
				id: row.guestId,
				customerId: row.customerId,
				orderId: row.guestOrderId,
				orderCreated: row.orderCreated,
				admissionTier: row.guestAdmissionTier,
				status: row.guestStatus,
				checkInTime: row.guestCheckInTime,
				eventId: row.eventId,
				eventName: row.eventName,
				eventDate: row.eventDate,
				upgradeProductId: null,
				upgradePrice: null,
				upgradeName: null,
				// upgradeProductId: row.upgradeProductId,
				// upgradePrice: row.upgradePrice ? Number(row.upgradePrice) : null,
				// upgradeName: row.upgradeName,
				qrPayload
			});
		}

		return tickets;
	} catch (e) {
		throw new TicketsServiceError('Could not query orders for customer', 'UNKNOWN', e);
	}
}

export async function getCustomerActiveAccommodationsByOrderId(orderId: string): Promise<CustomerAccommodation[]> {
	let rows;
	try {
		rows = await sql`
			SELECT DISTINCT
				o.created AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles' as order_created,
				o.id as order_id,
				o.customer_id,
				p."name" as product_name,
				e.id as event_id,
				e.name as event_name,
				e.date AT TIME ZONE 'UTC' event_date
			FROM orders o
			LEFT JOIN order_items as oi
				on oi.order_id = o.id
			LEFT JOIN events as e
				on (select event_id from products where id = oi.product_id) = e.id
			LEFT JOIN products as p
				on oi.product_id = p.id
			WHERE o.customer_id = (
					SELECT customer_id
					FROM orders
					WHERE id = ${orderId}
				)
			AND p."type" = 'accomodation'
			AND e.status = 'active'
			AND o.status = 'complete'
		`;

		// Inject the QR Codes
		const accomodations = [];
		for (const row of rows) {
			accomodations.push({
				customerId: row.customerId,
				orderId: row.orderId,
				orderCreated: row.orderCreated,
				productName: row.productName,
				eventId: row.eventId,
				eventName: row.eventName,
				eventDate: row.eventDate
			});
		}

		return accomodations;
	} catch (e) {
		throw new TicketsServiceError('Could not query orders for customer', 'UNKNOWN', e);
	}
}

/**
 * TICKET TRANSFERS METHODOLOGY
 * A customer makes an order, and later decides to transfer one or more of their tickets to another party:
 * - it's a private sale of all tickets to an untrusted source, so the transfer must be initiated
 *   by the original customer, and accepted by the transferee in some secure way
 *   (this can be us manually doing it on their behalf via written email, or a mechanism on the tickets page)
 * - it's a single shared ticket to a friend who will not arrive as a group, the transfer will only be intiated by the
 *   original customer, and the transferee will still need to accept the transfer via automated email token
 * - once any part of an order has been transferred, its status must be marked as such (but does not indicate all items have been transferred)
 *   This is because from a ledger standpoint, the order needs to denote that not all tickets purchased with the order
 *   are matched to an active guest on the original order.
 * - "guests" are the only thing transferred. "order items" still represent what was purchased in the original order and amount,
 *   so those will not be duplicated and attached to a transfer (the transferee did not "order" "products" from us,
 *   they were granted the result of the product, "guests")
 * - This means that a transfer order cannot "exist" on its own - the ledger starts with the "parent order", and all child orders
 *   are merely records of "guest" transfers
 * - The transferee will be upserted into customers, which means the original customer will need to input first/last/email
 */
export async function transferTickets(
	orderId: string,
	{
		transferee,
		guestIds
	}: {
		transferee: {
			email: string;
			firstName: string;
			lastName: string;
		};
		guestIds: string[];
	}
) {
	if (!transferee) throw new TicketsServiceError('No transferee specified', 'INVALID');
	if (!guestIds?.length) throw new TicketsServiceError('No tickets specified', 'INVALID');

	const uniqueGuestIds = [...new Set(guestIds)];

	// Everything happens in one transaction: the guest rows are locked, so two concurrent
	// transfers of the same ticket can't both succeed, and a failure part way through rolls back
	try {
		return await sql.begin(async tx => {
			const [order] = await tx`
				SELECT *
				FROM orders
				WHERE id = ${orderId}
				FOR UPDATE
			`;

			if (!order) throw new TicketsServiceError('Order not found', 'NOT_FOUND');
			if (order.status === 'canceled') throw new TicketsServiceError('Cannot transfer this order', 'NOT_PERMITTED');

			const originalGuests = await tx`
				SELECT *
				FROM guests
				WHERE order_id = ${orderId}
				AND id IN ${tx(uniqueGuestIds)}
				ORDER BY id
				FOR UPDATE
			`;

			if (originalGuests.length !== uniqueGuestIds.length) throw new TicketsServiceError('Guests not found', 'NOT_FOUND');
			// Only tickets that haven't been used or transferred yet can move to someone else
			if (originalGuests.some(g => g.status !== 'active')) throw new TicketsServiceError('Only active tickets can be transferred', 'CONFLICT');

			// Find or insert a customer record for the transferee
			const normalizedEmail = transferee.email.toLowerCase().trim();
			let [dbCustomer] = await tx`
				SELECT *
				FROM customers
				WHERE email = ${normalizedEmail}
			`;

			if (!dbCustomer) {
				const newCustomer = {
					id: uuidV4(),
					firstName: transferee.firstName.trim(),
					lastName: transferee.lastName.trim(),
					email: normalizedEmail
				};

				[dbCustomer] = await tx`
					INSERT INTO customers ${tx(newCustomer)}
					RETURNING *
				`;
			}

			// Create a new order for 0 dollars, create guests and tickets
			const transfereeOrderId = uuidV4(),
				transfereeOrder = {
					id: transfereeOrderId,
					parentOrderId: order.id,
					status: 'complete',
					amount: 0, // 0 dollar amount because no money was collected
					customerId: dbCustomer.id
				};

			await tx`
				INSERT INTO orders ${tx(transfereeOrder)}
			`;

			// Mark the order as transferred in our system, disable the original guests
			await tx`
				UPDATE orders
				SET
					status = 'transferred'
				WHERE id = ${orderId}
			`;
			await tx`
				UPDATE guests
				SET
					status = 'archived',
					updated = now()
				WHERE order_id = ${orderId}
				AND id IN ${tx(uniqueGuestIds)}
			`;

			// Duplicate all original guests but with the transferee's name and id
			const transfereeGuests = originalGuests.map((g, j) => {
				const guest = buildGuestRecord({
					firstName: dbCustomer.firstName,
					lastName: dbCustomer.lastName + (j > 0 ? ` Guest ${j}` : ''),
					createdReason: 'transfer',
					eventId: g.eventId,
					orderId: transfereeOrderId,
					admissionTier: g.admissionTier
				});

				return { ...guest, meta: tx.json(guest.meta as JSONValue) };
			});

			await tx`
				INSERT INTO guests ${tx(transfereeGuests)}
			`;

			return {
				transferee: dbCustomer,
				order: transfereeOrder
			};
		});
	} catch (e) {
		if (e instanceof TicketsServiceError) throw e;

		throw new TicketsServiceError('Could not transfer tickets', 'UNKNOWN', e);
	}
}

/**
 * True when every order in `orderIds` belongs to the same customer as `tokenOrderId`.
 * The tickets page lists all of a customer's orders, so this is the scope an order token grants.
 */
export async function ordersBelongToTokenCustomer(tokenOrderId: string, orderIds: string[]): Promise<boolean> {
	const uniqueOrderIds = [...new Set(orderIds)];
	if (!uniqueOrderIds.length) return false;

	try {
		const [{ count }] = await sql`
			SELECT count(*)::int as count
			FROM orders
			WHERE id IN ${sql(uniqueOrderIds)}
			AND customer_id = (
				SELECT customer_id
				FROM orders
				WHERE id = ${tokenOrderId}
			)
		`;

		return count === uniqueOrderIds.length;
	} catch (e) {
		throw new TicketsServiceError('Could not query orders', 'UNKNOWN', e);
	}
}

export async function inspectTicket(ticketToken: string): Promise<TicketInspection> {
	let guest: TicketInspection | undefined;
	// For now, this is happening directly with ticket seeds
	try {
		[guest] = await sql<TicketInspection[]>`
			SELECT
				g.id,
				g.first_name,
				g.last_name,
				g.created,
				g.status,
				g.order_id,
				g.created_reason,
				g.admission_tier,
				g.check_in_time,
				e.id AS event_id,
				e.name AS event_name,
				e.date AS event_date,
				e.status AS event_status
			FROM guests AS g
			LEFT JOIN events AS e
				ON g.event_id = e.id
			WHERE g.ticket_seed = ${ticketToken}
		`;
	} catch (e) {
		throw new TicketsServiceError('Could not query guests for order', 'UNKNOWN', e);
	}

	if (!guest) throw new TicketsServiceError('Ticket not found for guest', 'TICKET_NOT_FOUND');

	return guest;
}

export async function checkInWithTicket(ticketToken: string, scannedBy: string): Promise<TicketInspection> {
	let guest: TicketInspection | undefined;
	// For now, this is happening directly with ticket seeds
	try {
		[guest] = await sql<TicketInspection[]>`
			SELECT
				g.id,
				g.first_name,
				g.last_name,
				g.status,
				g.order_id,
				g.admission_tier,
				g.check_in_time,
				e.id AS event_id,
				e.name AS event_name,
				e.date AS event_date,
				e.status AS event_status
			FROM guests AS g
			LEFT JOIN events AS e
				ON g.event_id = e.id
			WHERE g.ticket_seed = ${ticketToken}
		`;
	} catch (e) {
		throw new TicketsServiceError('Could not query guests for order', 'UNKNOWN', e);
	}

	if (!guest) throw new TicketsServiceError('Ticket not found for guest', 'TICKET_NOT_FOUND');

	// Guests can't check in more than once
	if (guest.status === 'checked_in') throw new TicketsServiceError('Guest already checked in', 'GUEST_ALREADY_CHECKED_IN', guest);
	// Both entities must be active to check in
	if (guest.status !== 'active') throw new TicketsServiceError('Guest no longer active', 'GUEST_NOT_ACTIVE', guest);
	if (guest.eventStatus !== 'active') throw new TicketsServiceError('Event no longer active', 'EVENT_NOT_ACTIVE', guest);

	// Guests can't check in earlier than 1 hour before the event starts
	if (new Date().getTime() < new Date(guest.eventDate).getTime() - 1000 * 60 * 60) throw new TicketsServiceError('Event has not started yet', 'EVENT_NOT_STARTED', guest);

	// Ticket and check in is valid - mark guest as checked in
	try {
		await sql`
			UPDATE guests
			SET
				status = 'checked_in',
				check_in_time = now(),
				updated_by = ${scannedBy},
				updated = now()
			WHERE id = ${guest.id}
		`;
	} catch (e) {
		throw new TicketsServiceError('Could not update guest', 'UNKNOWN', e);
	}

	return guest;
}
