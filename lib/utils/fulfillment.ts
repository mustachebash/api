import type { Metadata } from './db.js';
import crypto from 'node:crypto';
import type { TransactionSql } from 'postgres';
import type { Customer } from '../services/customers.js';

export type Contact = Pick<Customer, 'firstName' | 'lastName' | 'email'>;

// Concurrent checkouts and transfers can name the same new customer. Never overwrite
// a returning customer's name from unverified input.
export async function findOrCreateCustomer(tx: TransactionSql, contact: Contact): Promise<Customer> {
	const email = contact.email.toLowerCase().trim();
	const [existing] = await tx<Customer[]>`SELECT * FROM customers WHERE email=${email}`;
	if (existing) return existing;
	const [customer] = await tx<Customer[]>`
		INSERT INTO customers (id, email, first_name, last_name)
		VALUES (${crypto.randomUUID()}, ${email}, ${contact.firstName.trim()}, ${contact.lastName.trim()})
		ON CONFLICT(email) DO UPDATE SET email = excluded.email RETURNING *
	`;
	return customer;
}

export function guestName(lastName: string, index: number): string {
	const suffix = index > 0 ? ` Guest ${index}` : '';
	return lastName.slice(0, 128 - suffix.length) + suffix;
}

export type GuestInput = {
	firstName: string;
	lastName: string;
	createdReason: 'purchase' | 'comp' | 'transfer';
	orderId?: string | null;
	createdBy?: string | null;
	eventId: string;
	admissionTier: string;
	meta?: Metadata;
};

/**
 * Validate guest input and build the row to insert (new id and ticket seed), without writing it
 */
export function buildGuestRecord({ firstName, lastName, createdReason, orderId = null, createdBy = null, eventId, admissionTier, meta }: GuestInput) {
	if (!firstName || !lastName || !eventId || !admissionTier || !createdReason || (orderId === null && createdReason === 'purchase')) throw new Error('Missing guest data');

	return {
		id: crypto.randomUUID(),
		firstName: firstName.trim(),
		lastName: lastName.trim(),
		admissionTier,
		orderId,
		eventId,
		createdBy,
		createdReason,
		ticketSeed: crypto.randomBytes(12).toString('hex'),
		meta: {
			...meta
		}
	};
}
