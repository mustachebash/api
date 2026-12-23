/**
 * Transactions service handles all transaction operations and Braintree
 * @type {object}
 */
import type { Metadata } from '../utils/db.js';
import { ServiceError } from '../utils/service-error.js';
import type { Transaction as ProcessorTransaction } from 'braintree';
import { gateway } from '../utils/payments.js';
import { sql } from '../utils/db.js';
import { braintree as btConfig } from '../config.js';

class TransactionsServiceError extends ServiceError {}

export type Transaction = {
	id: string;
	amount: number | null;
	created: Date;
	type: 'sale' | 'refund' | 'void';
	orderId: string;
	processorTransactionId: string | null;
	processorCreatedAt: Date | null;
	processor: string | null;
	parentTransactionId: string | null;
	meta: Metadata;
};

type TransactionRow = Omit<Transaction, 'amount'> & { amount: string | null };

const transactionColumns = ['id', 'amount', 'created', 'type', 'order_id', 'processor_transaction_id', 'processor_created_at', 'processor', 'parent_transaction_id', 'meta'];

const convertAmountToNumber = (t: TransactionRow): Transaction => ({
	...t,
	amount: t.amount !== null ? Number(t.amount) : null
});

export async function getTransactions({
	type,
	orderId,
	orderBy = 'created',
	limit,
	sort = 'desc'
}: { type?: string; orderId?: string; orderBy?: string; limit?: number; sort?: 'asc' | 'desc' } = {}): Promise<Transaction[]> {
	try {
		const transactions = await sql<TransactionRow[]>`
			SELECT ${sql(transactionColumns)}
			FROM transactions
			WHERE 1 = 1
			${orderId ? sql`AND order_id = ${orderId}` : sql``}
			${type ? sql`AND type = ${type}` : sql``}
			ORDER BY ${sql(orderBy)} ${sort === 'desc' ? sql`desc` : sql`asc`}
			${limit && Number(limit) ? sql`LIMIT ${limit}` : sql``}
		`;

		return transactions.map(convertAmountToNumber);
	} catch (e) {
		throw new TransactionsServiceError('Could not query transactions', 'DB_ERROR', e);
	}
}

export async function getTransaction(id: string): Promise<Transaction> {
	let transaction: Transaction | undefined;
	try {
		[transaction] = (
			await sql<TransactionRow[]>`
			SELECT ${sql(transactionColumns)}
			FROM transactions
			WHERE id = ${id}
		`
		).map(convertAmountToNumber);
	} catch (e) {
		throw new TransactionsServiceError('Could not query transaction', 'DB_ERROR', e);
	}

	if (!transaction) throw new TransactionsServiceError('Transaction not found', 'NOT_FOUND');

	return transaction;
}

export async function getTransactionProcessorDetails(id: string): Promise<Omit<ProcessorTransaction, 'merchantId'> & { merchantId: string | undefined }> {
	let transaction: { processorTransactionId: string | null } | undefined;
	try {
		[transaction] = await sql<{ processorTransactionId: string | null }[]>`
			SELECT processor_transaction_id
			FROM transactions
			WHERE id = ${id}
		`;
	} catch (e) {
		throw new TransactionsServiceError('Could not query transaction', 'DB_ERROR', e);
	}

	if (!transaction?.processorTransactionId) throw new TransactionsServiceError('Transaction not found', 'NOT_FOUND');

	try {
		return { ...(await gateway.transaction.find(transaction.processorTransactionId)), merchantId: btConfig.merchantId };
	} catch (e) {
		throw new TransactionsServiceError('Processor transaction not found', 'BRAINTREE_ERROR', e);
	}
}
