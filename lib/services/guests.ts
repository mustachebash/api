/**
 * Guests Service
 * Handles all guest/ticket actions
 * @type {Object}
 */
import type { Metadata } from '../utils/db.js';
import { ServiceError } from '../utils/service-error.js';
import { buildGuestRecord, type GuestInput } from '../utils/fulfillment.js';
import type { GuestUpdateInput } from '../utils/validation.js';
import { sql } from '../utils/db.js';

class GuestsServiceError extends ServiceError {}

export type Guest = {
	id: string;
	firstName: string;
	lastName: string;
	admissionTier: string;
	created: Date;
	updated: Date;
	updatedBy: string | null;
	createdBy: string | null;
	createdReason: 'purchase' | 'comp' | 'transfer';
	status: 'active' | 'checked_in' | 'archived';
	checkInTime: Date | null;
	orderId: string | null;
	eventId: string;
	meta: Metadata;
};

const guestColumns = ['id', 'first_name', 'last_name', 'admission_tier', 'created', 'updated', 'updated_by', 'created_by', 'created_reason', 'status', 'check_in_time', 'order_id', 'event_id', 'meta'];

export async function createGuest(input: GuestInput): Promise<Guest> {
	try {
		const guest = buildGuestRecord(input);
		const [createdGuest] = await sql<Guest[]>`
			INSERT INTO guests ${sql({ ...guest, meta: sql.json(guest.meta) })}
			RETURNING ${sql(guestColumns)}
		`;
		return createdGuest;
	} catch (e) {
		throw new GuestsServiceError('Could not create guest', 'DB_ERROR', e);
	}
}
type GuestQueryOptions = {
	limit?: number;
	eventId?: string;
	admissionTier?: string;
	createdReason?: string;
	orderBy?: string;
	sort?: 'asc' | 'desc';
};
export async function getGuests({ limit, eventId, admissionTier, createdReason, orderBy = 'created', sort = 'desc' }: GuestQueryOptions = {}): Promise<Guest[]> {
	try {
		const guests = await sql<Guest[]>`
						SELECT ${sql(guestColumns)}
						FROM guests
						WHERE 1 = 1
						${eventId ? sql`AND event_id = ${eventId}` : sql``}
						${admissionTier ? sql`AND admission_tier = ${admissionTier}` : sql``}
						${createdReason ? sql`AND created_reason = ${createdReason}` : sql``}
						ORDER BY ${sql(orderBy)} ${sort === 'desc' ? sql`desc` : sql`asc`}
						${limit && Number(limit) ? sql`LIMIT ${limit}` : sql``}
		`;

		return guests;
	} catch (e) {
		throw new GuestsServiceError('Could not query guests', 'DB_ERROR', e);
	}
}

export async function getGuest(id: string): Promise<Guest> {
	let guest: Guest | undefined;
	try {
		[guest] = await sql<Guest[]>`
			SELECT ${sql(guestColumns)}
			FROM guests
			WHERE id = ${id}
		`;
	} catch (e) {
		throw new GuestsServiceError('Could not query guest', 'DB_ERROR', e);
	}

	if (!guest) throw new GuestsServiceError('Guest not found', 'NOT_FOUND');

	return guest;
}

export async function updateGuest(id: string, updates: GuestUpdateInput & { updatedBy: string }): Promise<Guest> {
	for (const u in updates) {
		// Update whitelist
		if (!['status', 'firstName', 'lastName', 'updatedBy', 'meta', 'admissionTier'].includes(u)) throw new GuestsServiceError('Invalid guest data', 'INVALID');
	}

	if (Object.keys(updates).length === 1 && updates.updatedBy) throw new GuestsServiceError('Invalid guest data', 'INVALID');

	const fields = { ...updates, ...(updates.status && { checkInTime: updates.status === 'checked_in' ? new Date() : null }) };

	try {
		return await sql.begin(async tx => {
			const [guest] = await tx<Pick<Guest, 'status' | 'orderId' | 'eventId' | 'admissionTier'>[]>`
				SELECT status, order_id, event_id, admission_tier FROM guests WHERE id = ${id} FOR UPDATE
			`;
			if (!guest) throw new GuestsServiceError('Guest not found', 'NOT_FOUND');
			if (updates.status && guest.status === 'archived' && guest.orderId) {
				const [order] = await tx<{ status: string }[]>`SELECT status FROM orders WHERE id = ${guest.orderId}`;
				if (order.status !== 'complete') throw new GuestsServiceError('Cannot restore a retired ticket', 'INVALID');
			}
			// Transfer children have no order_items. Walk the parent chain to protect purchased VIP admission.
			if (updates.admissionTier === 'general' && guest.admissionTier === 'vip' && guest.orderId) {
				const [vip] = await tx<{ id: string }[]>`
					WITH RECURSIVE lineage AS (
						SELECT id, parent_order_id FROM orders WHERE id = ${guest.orderId}
						UNION
						SELECT o.id, o.parent_order_id FROM orders o JOIN lineage l ON l.parent_order_id = o.id
					)
					SELECT p.id FROM lineage l
					JOIN order_items i ON i.order_id = l.id
					JOIN products p ON p.id = i.product_id
					WHERE p.event_id = ${guest.eventId} AND p.admission_tier = 'vip' LIMIT 1
				`;
				if (vip) throw new GuestsServiceError('Cannot downgrade a purchased VIP admission', 'INVALID');
			}
			const [updated] = await tx<Guest[]>`
				UPDATE guests SET ${tx(fields)}, updated = now()
				WHERE id = ${id}
				RETURNING ${tx(guestColumns)}
			`;
			return updated;
		});
	} catch (e) {
		if (e instanceof GuestsServiceError) throw e;
		throw new GuestsServiceError('Could not update guest', 'DB_ERROR', e);
	}
}

export async function archiveGuest(id: string, updatedBy: string): Promise<Guest> {
	let guest: Guest | undefined;
	try {
		[guest] = await sql<Guest[]>`
			UPDATE guests
			SET status = 'archived', updated = now(), updated_by = ${updatedBy}
			WHERE id = ${id}
			RETURNING ${sql(guestColumns)}
		`;
	} catch (e) {
		throw new GuestsServiceError('Could not archive guest', 'DB_ERROR', e);
	}

	if (!guest) throw new GuestsServiceError('Guest not found', 'NOT_FOUND');

	return guest;
}
