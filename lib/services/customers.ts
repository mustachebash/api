/**
 * Customers Service
 * Handles all customer actions
 * @type {Object}
 */
import type { Metadata } from '../utils/db.js';
import { ServiceError } from '../utils/service-error.js';
import { sql } from '../utils/db.js';
import { randomUUID as uuidV4 } from 'node:crypto';

export class CustomerServiceError extends ServiceError {}

export type Customer = {
	id: string;
	email: string;
	firstName: string;
	lastName: string;
	created: Date;
	updated: Date;
	updatedBy: string | null;
	meta: Metadata;
};

const customerColumns = ['id', 'email', 'first_name', 'last_name', 'created', 'updated', 'updated_by', 'meta'];

type CustomerInput = Pick<Customer, 'email' | 'firstName' | 'lastName'> & { meta?: Metadata };
export async function createCustomer({ firstName, lastName, email, meta }: CustomerInput): Promise<Customer> {
	if (!firstName || !lastName || !email) throw new CustomerServiceError('Missing customer data', 'INVALID');
	if (!/.+@.+\..{2,}/.test(email)) throw new CustomerServiceError('Invalid email', 'INVALID');

	const customer = {
		id: uuidV4(),
		firstName,
		lastName,
		email,
		meta: {
			...meta
		}
	};

	try {
		const [createdCustomer] = await sql<Customer[]>`
			INSERT INTO customers ${sql({ ...customer, meta: sql.json(customer.meta) })}
			RETURNING ${sql(customerColumns)}
		`;

		return createdCustomer;
	} catch (e) {
		if (e instanceof sql.PostgresError && e.code === '23505') throw new CustomerServiceError('Duplicate email', 'INVALID', e);
		throw new CustomerServiceError('Could not create customer', 'DB_ERROR', e);
	}
}

export async function getCustomers(): Promise<Customer[]> {
	try {
		const customers = await sql<Customer[]>`
			SELECT ${sql(customerColumns)}
			FROM customers
		`;

		return customers;
	} catch (e) {
		throw new CustomerServiceError('Could not query customers', 'DB_ERROR', e);
	}
}

export async function getCustomer(id: string): Promise<Customer> {
	let customer: Customer | undefined;
	try {
		[customer] = await sql<Customer[]>`
			SELECT ${sql(customerColumns)}
			FROM customers
			WHERE id = ${id}
		`;
	} catch (e) {
		throw new CustomerServiceError('Could not query customers', 'DB_ERROR', e);
	}

	if (!customer) throw new CustomerServiceError('Customer not found', 'NOT_FOUND');

	return customer;
}
