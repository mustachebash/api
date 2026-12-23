import postgres from 'postgres';

type ServiceCode =
	| 'INVALID'
	| 'NOT_FOUND'
	| 'UNAUTHORIZED'
	| 'NOT_PERMITTED'
	| 'CONFLICT'
	| 'GONE'
	| 'DB_ERROR'
	| 'BRAINTREE_ERROR'
	| 'UNKNOWN'
	| 'GUEST_ALREADY_CHECKED_IN'
	| 'EVENT_NOT_ACTIVE'
	| 'EVENT_NOT_STARTED'
	| 'GUEST_NOT_ACTIVE'
	| 'TICKET_NOT_FOUND'
	| 'REFUND_NOT_ALLOWED'
	| 'INVALID_PROCESSOR';

export class ServiceError extends Error {
	constructor(
		message: string,
		public readonly code: ServiceCode,
		public readonly context?: unknown
	) {
		super(message);
		this.name = new.target.name;
		// Constraint errors for invalid references and out-of-range request fields
		// are caller errors. Keep internal DB failures and their context private.
		if (code === 'DB_ERROR' && context instanceof postgres.PostgresError && ['23503', '22001', '22003', '22P02', '22007', '22008'].includes(context.code)) this.code = 'INVALID';
	}
}
