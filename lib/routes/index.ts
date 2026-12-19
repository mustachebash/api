/**
 * API Router handles entity routing and miscellaneous
 */
import Router from '@koa/router';
import { isRecordLike, isServiceError } from '../utils/type-guards.js';
import { authorizeUser, requiresPermission } from '../middleware/auth.js';
import { authenticateGoogleUser, refreshAccessToken } from '../services/auth.js';
import { getEventSettings } from '../services/events.js';
import { generateOrderToken, validateOrderToken } from '../services/orders.js';
import { checkInWithTicket, getCustomerActiveTicketsByOrderId, getCustomerActiveAccommodationsByOrderId, inspectTicket, ordersBelongToTokenCustomer, transferTickets } from '../services/tickets.js';
import customersRouter from './customers.js';
import ordersRouter from './orders.js';
import transactionsRouter from './transactions.js';
import sitesRouter from './sites.js';
import eventsRouter from './events.js';
import productsRouter from './products.js';
import promosRouter from './promos.js';
import guestsRouter from './guests.js';
import usersRouter from './users.js';
import { getCustomer } from '../services/customers.js';
import { formatRecipient, sendTransfereeConfirmation, upsertEmailSubscriber } from '../services/email.js';
import { AppContext } from '../index.js';

const apiRouter = new Router<AppContext['state'], AppContext>();

apiRouter.use(customersRouter.routes());
apiRouter.use(ordersRouter.routes());
apiRouter.use(transactionsRouter.routes());
apiRouter.use(sitesRouter.routes());
apiRouter.use(eventsRouter.routes());
apiRouter.use(productsRouter.routes());
apiRouter.use(promosRouter.routes());
apiRouter.use(guestsRouter.routes());
apiRouter.use(usersRouter.routes());

const EMAIL_LIST = '90392ecd5e',
	EMAIL_TAG = 'Mustache Bash 2025 Attendee';
// TODO: add route access to get all current `customer` orders
// /v1/me/orders?token=<customer "access" token>
apiRouter
	.get('/mytickets', async ctx => {
		if (!ctx.query.t || typeof ctx.query.t !== 'string') throw ctx.throw(400);

		const { sub: orderId } = validateOrderToken(ctx.query.t);

		// TODO: make this one large query that returns all the public data needed
		let tickets;
		try {
			tickets = await getCustomerActiveTicketsByOrderId(orderId);
		} catch (e) {
			if (isServiceError(e)) {
				if (e.code === 'NOT_FOUND') throw ctx.throw(404);
			}

			throw e;
		}

		let accommodations;
		try {
			accommodations = await getCustomerActiveAccommodationsByOrderId(orderId);
		} catch (e) {
			if (isServiceError(e)) {
				if (e.code === 'NOT_FOUND') throw ctx.throw(404);
			}

			throw e;
		}

		if (!tickets.length && !accommodations.length) {
			return (ctx.status = 204);
		}

		let customer;
		try {
			customer = await getCustomer(tickets[0]?.customerId || accommodations[0]?.customerId);
		} catch (e) {
			if (isServiceError(e)) {
				if (e.code === 'NOT_FOUND') throw ctx.throw(404);
			}

			throw e;
		}

		return (ctx.body = {
			customer: {
				firstName: customer.firstName,
				lastName: customer.lastName,
				email: customer.email
			},
			tickets,
			accommodations
		});
	})
	.post('/mytickets/transfers', async ctx => {
		if (!isRecordLike(ctx.request.body)) throw ctx.throw(400);

		if (!ctx.request.body.orderToken || typeof ctx.request.body.orderToken !== 'string') throw ctx.throw(400);

		// Use the order token as authorization
		const { sub: tokenOrderId } = validateOrderToken(ctx.request.body.orderToken);

		const { tickets: rawTickets, transferee: rawTransferee } = ctx.request.body;
		if (!Array.isArray(rawTickets) || !rawTickets.length) throw ctx.throw(400);
		if (!rawTickets.every(t => isRecordLike(t) && typeof t.orderId === 'string' && typeof t.id === 'string')) throw ctx.throw(400);
		if (!isRecordLike(rawTransferee)) throw ctx.throw(400);
		if (!['email', 'firstName', 'lastName'].every(k => typeof rawTransferee[k] === 'string' && (rawTransferee[k] as string).trim() !== '')) throw ctx.throw(400);

		const selectedTickets = rawTickets as Array<{ orderId: string; id: string }>,
			transferee = rawTransferee as { email: string; firstName: string; lastName: string },
			orderIds = new Set<string>(selectedTickets.map(ticket => ticket.orderId));

		// One plain email address only, so a transfer can't fan out to extra recipients
		if (!formatRecipient(transferee.firstName, transferee.lastName, transferee.email)) throw ctx.throw(400);

		// The token only grants access to its own customer's orders
		if (!(await ordersBelongToTokenCustomer(tokenOrderId, [...orderIds]))) throw ctx.throw(403);

		const newOrderTokens: string[] = [],
			parentOrderIds: string[] = [];
		for (const orderId of orderIds.values()) {
			const guestIds = selectedTickets.filter(ticket => ticket.orderId === orderId).map(ticket => ticket.id);
			try {
				const { order } = await transferTickets(orderId, { transferee, guestIds }),
					{ id, parentOrderId } = order;

				parentOrderIds.push(parentOrderId);
				try {
					newOrderTokens.push(await generateOrderToken(id));
				} catch (e) {
					ctx.state.log.error(e, 'Error creating order token');
				}
			} catch (e) {
				if (isServiceError(e) && e.code === 'INVALID') throw ctx.throw(400, e, { expose: false });
				if (isServiceError(e) && e.code === 'NOT_FOUND') throw ctx.throw(404);
				if (isServiceError(e) && e.code === 'CONFLICT') throw ctx.throw(409, 'Only active tickets can be transferred');
				if (isServiceError(e) && e.code === 'NOT_PERMITTED') throw ctx.throw(403);

				if (e instanceof Error) throw ctx.throw(e);
				throw e;
			}
		}

		// Send a transfer email
		const { email, firstName, lastName } = transferee;
		// The first order token and parent order id are fine for this
		sendTransfereeConfirmation(firstName, lastName, email, parentOrderIds[0], newOrderTokens[0]);
		// Add them to the mailing list and tag as an attendee
		upsertEmailSubscriber(EMAIL_LIST, { email, firstName, lastName, tags: [EMAIL_TAG] });

		ctx.status = 201;
		return (ctx.body = {});
	});

apiRouter.get('/event-settings/:eventId', async ctx => {
	try {
		const eventSettings = await getEventSettings(ctx.params.eventId);

		return (ctx.body = eventSettings);
	} catch (e) {
		if (isServiceError(e) && e.code === 'NOT_FOUND') throw ctx.throw(404);

		if (e instanceof Error) throw ctx.throw(e);
		throw e;
	}
});

apiRouter.post('/check-ins', authorizeUser, requiresPermission('doorman'), async ctx => {
	if (!isRecordLike(ctx.request.body) || !ctx.request.body.ticketToken) throw ctx.throw(400);

	try {
		const response = await checkInWithTicket(ctx.request.body.ticketToken as string, ctx.state.user!.id);

		return (ctx.body = response);
	} catch (e) {
		if (isRecordLike(e)) {
			if (e.code === 'TICKET_NOT_FOUND') throw ctx.throw(404);

			// These codes will trigger a JSON response but 4xx status
			const codeStatuses: Record<string, number> = {
				GUEST_ALREADY_CHECKED_IN: 409,
				EVENT_NOT_ACTIVE: 410,
				EVENT_NOT_STARTED: 412,
				TICKET_NOT_ACTIVE: 423,
				GUEST_NOT_ACTIVE: 423
			};
			// For response bodies on errors, we need to manually set the response
			// This will not trigger an error event, or stop upstream propagation
			// if(Object.keys(codeStatuses).includes(e.code)) {
			if (typeof e.code === 'string' && e.code in codeStatuses) {
				ctx.status = codeStatuses[e.code];
				return (ctx.body = isRecordLike(e.context) ? e.context : null);
			}
		}

		if (e instanceof Error) throw ctx.throw(e);
		throw e;
	}
});

apiRouter.post('/inspect', authorizeUser, requiresPermission('doorman'), async ctx => {
	if (!isRecordLike(ctx.request.body) || !ctx.request.body.ticketToken) throw ctx.throw(400);

	try {
		const response = await inspectTicket(ctx.request.body.ticketToken as string);

		return (ctx.body = response);
	} catch (e) {
		if (isRecordLike(e)) {
			if (e.code === 'TICKET_NOT_FOUND') throw ctx.throw(404);
		}

		if (e instanceof Error) throw ctx.throw(e);
		throw e;
	}
});

apiRouter.post('/authenticate', async ctx => {
	const requestBody = ctx.request.body;
	if (!isRecordLike(requestBody)) throw ctx.throw(400);
	if (typeof requestBody.token !== 'string') throw ctx.throw(400);
	if (requestBody.authority !== 'google') throw ctx.throw(400, 'Unsupported authentication authority');

	try {
		return (ctx.body = await authenticateGoogleUser(requestBody.token, { userAgent: ctx.get('user-agent'), ip: ctx.ip }));
	} catch (e) {
		if (isServiceError(e) && e.code === 'UNAUTHORIZED') throw ctx.throw(401);

		if (e instanceof Error) throw ctx.throw(e);
		throw e;
	}
});

apiRouter.post('/refresh-access-token', async ctx => {
	const requestBody = ctx.request.body;
	if (!isRecordLike(requestBody)) throw ctx.throw(400);
	if (typeof requestBody.refreshToken !== 'string') throw ctx.throw(400);

	try {
		const accessToken = await refreshAccessToken(requestBody.refreshToken, { userAgent: ctx.get('user-agent'), ip: ctx.ip });

		ctx.status = 201;
		return (ctx.body = { accessToken });
	} catch (e) {
		if (isServiceError(e) && e.code === 'UNAUTHORIZED') throw ctx.throw(403);

		if (e instanceof Error) throw ctx.throw(e);
		throw e;
	}
});

class ClientError extends Error {
	code: string;
	userAgent: string;
	clientErrorName?: string;
	path?: string;
	filename?: string;
	lineno?: string;
	colno?: string;
	clientErrorStack?: string;

	constructor(err: Record<string, string>, { userAgent }: { userAgent: string }) {
		super(err.message);

		this.name = this.constructor.name;
		this.code = 'CLIENT_ERROR';
		this.userAgent = userAgent;
		this.clientErrorName = err.name;
		this.path = err.path;
		this.filename = err.filename;
		this.lineno = err.lineno;
		this.colno = err.colno;
		this.clientErrorStack = err.stack;
	}
}

apiRouter.post('/errors', ctx => {
	const clientError = ctx.request.body,
		err = new ClientError(clientError as Record<string, string>, { userAgent: ctx.get('user-agent') });

	ctx.state.log.error(err);

	return (ctx.status = 204);
});

export default apiRouter;
