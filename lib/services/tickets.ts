/**
 * Tickets Service
 * Handles all guest/ticket actions
 * @type {Object}
 */
import { ServiceError } from '../utils/service-error.js';
import { randomUUID as uuidV4 } from 'node:crypto';
import { buildGuestRecord, guestName, findOrCreateCustomer, type Contact } from '../utils/fulfillment.js';
import type { Guest } from './guests.js';
import type { Order } from './orders.js';
import type { TransactionSql } from 'postgres';
import { sql } from '../utils/db.js';

export class TicketsServiceError extends ServiceError {}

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
	orderId: string | null;
	createdReason: Guest['createdReason'];
	admissionTier: string;
	checkInTime: Date | null;
	eventId: string;
	eventName: string;
	eventDate: Date;
	eventStatus: string;
};

// V1 scanners read the short, revocable seed directly.
export async function getOrderTickets(orderId: string): Promise<Ticket[]> {
	try {
		return await sql<Ticket[]>`
			SELECT g.id, g.admission_tier, e.id AS event_id, e.name AS event_name, e.date AS event_date,
				g.ticket_seed AS qr_payload, g.status, g.first_name, g.last_name
			FROM guests g JOIN events e ON g.event_id = e.id WHERE g.order_id = ${orderId}
		`;
	} catch (e) {
		throw new TicketsServiceError('Could not query order tickets', 'DB_ERROR', e);
	}
}

// A link covers the customer's other orders too. One row per guest even for mixed carts.
export async function getCustomerActiveTicketsByOrderId(orderId: string): Promise<CustomerTicket[]> {
	try {
		return await sql<CustomerTicket[]>`
			SELECT o.created AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles' AS order_created,
				o.customer_id, g.id, g.status, g.check_in_time, g.admission_tier, g.ticket_seed AS qr_payload, g.order_id,
				e.id AS event_id, e.name AS event_name, e.date AT TIME ZONE 'UTC' AS event_date,
				NULL AS upgrade_product_id, NULL AS upgrade_price, NULL AS upgrade_name
			FROM orders o JOIN guests g ON g.order_id = o.id JOIN events e ON e.id = g.event_id
			WHERE o.customer_id = (SELECT customer_id FROM orders WHERE id = ${orderId})
				AND g.status <> 'archived' AND e.status = 'active'
		`;
	} catch (e) {
		throw new TicketsServiceError('Could not query customer tickets', 'DB_ERROR', e);
	}
}

export async function getCustomerActiveAccommodationsByOrderId(orderId: string): Promise<CustomerAccommodation[]> {
	try {
		return await sql<CustomerAccommodation[]>`
			SELECT DISTINCT o.created AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles' AS order_created,
				o.id AS order_id, o.customer_id, p.name AS product_name,
				e.id AS event_id, e.name AS event_name, e.date AT TIME ZONE 'UTC' AS event_date
			FROM orders o JOIN order_items i ON i.order_id = o.id JOIN products p ON p.id = i.product_id
			JOIN events e ON p.event_id = e.id
			WHERE o.customer_id = (SELECT customer_id FROM orders WHERE id = ${orderId})
				AND p.type = 'accomodation' AND e.status = 'active' AND o.status = 'complete'
		`;
	} catch (e) {
		throw new TicketsServiceError('Could not query accommodations', 'DB_ERROR', e);
	}
}

export type Selection = { orderId: string; id: string };
type Transfer = { id: string; parentOrderId: string };

// A transfer creates a zero-dollar child order with new seeds. Only guests move,
// so the original ledger still owns the order items and the payment.
async function moveGuests(tx: TransactionSql, orderId: string, guestIds: string[], recipient: Contact & { id: string }): Promise<Transfer> {
	const guests = await tx<Pick<Guest, 'status' | 'eventId' | 'admissionTier'>[]>`
		SELECT status, event_id, admission_tier FROM guests WHERE order_id = ${orderId}
			AND id IN ${tx(guestIds)} ORDER BY id FOR UPDATE
	`;
	if (guests.length !== guestIds.length) throw new TicketsServiceError('Guests not found', 'NOT_FOUND');
	if (guests.some(g => g.status !== 'active')) throw new TicketsServiceError('Only active tickets can be transferred', 'CONFLICT');
	const order = { id: uuidV4(), parentOrderId: orderId, status: 'complete', amount: 0, customerId: recipient.id };
	await tx`INSERT INTO orders ${tx(order)}`;
	await tx`UPDATE orders SET status='transferred' WHERE id=${orderId}`;
	await tx`UPDATE guests SET status='archived',updated=now() WHERE order_id=${orderId} AND id IN ${tx(guestIds)}`;
	const replacements = guests.map(({ eventId, admissionTier }, i) =>
		buildGuestRecord({
			firstName: recipient.firstName,
			lastName: guestName(recipient.lastName, i),
			createdReason: 'transfer',
			eventId,
			admissionTier,
			orderId: order.id
		})
	);
	await tx`INSERT INTO guests ${tx(replacements)}`;
	return order;
}

export async function transferTickets(tickets: Selection[], transferee: Contact, tokenOrderId?: string): Promise<{ orders: Transfer[]; transferee: Contact }> {
	const byOrder = new Map<string, Set<string>>();
	for (const { orderId, id } of tickets) {
		const guests = byOrder.get(orderId) ?? new Set<string>();
		guests.add(id);
		byOrder.set(orderId, guests);
	}
	if (!byOrder.size) throw new TicketsServiceError('No tickets specified', 'INVALID');
	try {
		return await sql.begin(async tx => {
			// Lock all parents first. Validate the entire selection in the same transaction.
			const originals = await tx<Pick<Order, 'id' | 'status'>[]>`
				SELECT id, status FROM orders
				WHERE id IN ${tx([...byOrder.keys()])}
				${tokenOrderId ? tx`AND customer_id = (SELECT customer_id FROM orders WHERE id = ${tokenOrderId})` : tx``}
				ORDER BY id FOR UPDATE
			`;
			if (originals.length !== byOrder.size) throw new TicketsServiceError('Invalid transfer order', tokenOrderId ? 'NOT_PERMITTED' : 'NOT_FOUND');
			if (originals.some(order => order.status === 'canceled')) throw new TicketsServiceError('Cannot transfer canceled order', 'NOT_PERMITTED');
			const recipient = await findOrCreateCustomer(tx, transferee);
			const orders: Transfer[] = [];
			for (const [orderId, ids] of byOrder) orders.push(await moveGuests(tx, orderId, [...ids], recipient));
			return { orders, transferee: recipient };
		});
	} catch (e) {
		if (e instanceof TicketsServiceError) throw e;
		throw new TicketsServiceError('Could not transfer tickets', 'DB_ERROR', e);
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
		throw new TicketsServiceError('Could not query guests for order', 'DB_ERROR', e);
	}

	if (!guest) throw new TicketsServiceError('Ticket not found for guest', 'TICKET_NOT_FOUND');

	return guest;
}

export type CheckIn = Omit<TicketInspection, 'created' | 'createdReason'>;
export async function checkInWithTicket(ticketToken: string, scannedBy: string): Promise<CheckIn> {
	try {
		return await sql.begin(async tx => {
			const [guest] = await tx<CheckIn[]>`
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
			FOR UPDATE OF g
			`;
			if (!guest) throw new TicketsServiceError('Ticket not found for guest', 'TICKET_NOT_FOUND');

			// Guests can't check in more than once
			if (guest.status === 'checked_in') throw new TicketsServiceError('Guest already checked in', 'GUEST_ALREADY_CHECKED_IN', guest);
			// Both entities must be active to check in
			if (guest.status !== 'active') throw new TicketsServiceError('Guest no longer active', 'GUEST_NOT_ACTIVE', guest);
			if (guest.eventStatus !== 'active') throw new TicketsServiceError('Event no longer active', 'EVENT_NOT_ACTIVE', guest);

			// Guests can't check in earlier than 1 hour before the event starts
			if (Date.now() < guest.eventDate.getTime() - 1000 * 60 * 60) throw new TicketsServiceError('Event has not started yet', 'EVENT_NOT_STARTED', guest);

			// Ticket and check in is valid - mark guest as checked in
			await tx`
			UPDATE guests
			SET
				status = 'checked_in',
				check_in_time = now(),
				updated_by = ${scannedBy},
				updated = now()
			WHERE id = ${guest.id}
		`;
			return guest;
		});
	} catch (e) {
		if (e instanceof TicketsServiceError) throw e;
		throw new TicketsServiceError('Could not check in guest', 'DB_ERROR', e);
	}
}
