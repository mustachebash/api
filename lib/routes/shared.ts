import { generateOrderToken } from '../services/orders.js';
import { sendTransfereeConfirmation, upsertEmailSubscriber } from '../services/email.js';
import type { Contact } from '../utils/fulfillment.js';
import type { AppContext, Next } from '../app.js';
import { isServiceError, isUuid } from '../utils/type-guards.js';
import type { ValidationResult } from '../utils/validation.js';

export const EMAIL_LIST = '90392ecd5e',
	EMAIL_TAG = 'Mustache Bash 2027 Attendee';

export function validated<T>(ctx: AppContext, result: ValidationResult<T>): T {
	if (!result.valid) throw ctx.throw(400, result.error, { expose: false });
	return result.data;
}

export function resourceId(ctx: AppContext, name = 'id'): string {
	const id: unknown = ctx.params[name];
	if (!isUuid(id)) throw ctx.throw(400);
	return id.toLowerCase();
}

export function created(ctx: AppContext, id: string) {
	ctx.set('Location', `https://${ctx.host}${ctx.path.replace(/\/$/, '')}/${id}`);
	ctx.status = 201;
}

// Keep shared HTTP policy at the router. Scanner conflicts and refresh failures
// have their own wire formats and are handled by their routes first.
export async function mapServiceErrors(ctx: AppContext, next: Next) {
	try {
		await next();
	} catch (e) {
		if (!isServiceError(e)) throw e;
		switch (e.code) {
			case 'INVALID':
				throw ctx.throw(400, e.message, { expose: false, cause: e });
			case 'UNAUTHORIZED':
				throw ctx.throw(401);
			case 'NOT_PERMITTED':
				throw ctx.throw(403);
			case 'NOT_FOUND':
			case 'TICKET_NOT_FOUND':
				throw ctx.throw(404);
			case 'CONFLICT':
				throw ctx.throw(409, 'Only active tickets can be transferred');
			case 'REFUND_NOT_ALLOWED':
				throw ctx.throw(409);
			case 'GONE':
				throw ctx.throw(410, e.message, { expose: false, cause: e });
			default:
				throw e;
		}
	}
}

// A link to the first child order covers every transferred ticket for this recipient.
export async function notifyTransfer(ctx: AppContext, { id, parentOrderId }: { id: string; parentOrderId: string }, { email, firstName, lastName }: Contact): Promise<void> {
	try {
		const token = await generateOrderToken(id);
		sendTransfereeConfirmation(firstName, lastName, email, parentOrderId, token);
	} catch (err) {
		ctx.state.log.error({ err, orderId: id }, 'Could not issue transfer link');
	}
	void upsertEmailSubscriber(EMAIL_LIST, { email, firstName, lastName, tags: [EMAIL_TAG] });
}
