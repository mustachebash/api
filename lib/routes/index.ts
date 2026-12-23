/**
 * API Router handles entity routing and miscellaneous
 */
import Router from '@koa/router';
import { isRecordLike, isServiceError } from '../utils/type-guards.js';
import { authorizeUser, requiresPermission } from '../middleware/auth.js';
import { authenticateGoogleUser, refreshAccessToken } from '../services/auth.js';
import { getEventSettings } from '../services/events.js';
import { validateOrderToken } from '../services/orders.js';
import { checkInWithTicket, getCustomerActiveTicketsByOrderId, getCustomerActiveAccommodationsByOrderId, inspectTicket, transferTickets } from '../services/tickets.js';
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
import type { AppContext } from '../app.js';

import { validated, resourceId, mapServiceErrors, notifyTransfer } from './shared.js';
import { validateCustomerTransfer, validateToken, validateClientError } from '../utils/validation.js';

const apiRouter = new Router<AppContext['state'], AppContext>();

apiRouter.use(mapServiceErrors);
apiRouter.use(customersRouter.routes());
apiRouter.use(ordersRouter.routes());
apiRouter.use(transactionsRouter.routes());
apiRouter.use(sitesRouter.routes());
apiRouter.use(eventsRouter.routes());
apiRouter.use(productsRouter.routes());
apiRouter.use(promosRouter.routes());
apiRouter.use(guestsRouter.routes());
apiRouter.use(usersRouter.routes());

apiRouter
	.get('/mytickets', async ctx => {
		if (typeof ctx.query.t !== 'string' || !ctx.query.t) throw ctx.throw(400);
		const { sub } = validateOrderToken(ctx.query.t);
		const [tickets, accommodations] = await Promise.all([getCustomerActiveTicketsByOrderId(sub), getCustomerActiveAccommodationsByOrderId(sub)]);
		if (!tickets.length && !accommodations.length) {
			ctx.status = 204;
			return;
		}
		const { firstName, lastName, email } = await getCustomer(tickets[0]?.customerId ?? accommodations[0].customerId);
		ctx.body = { customer: { firstName, lastName, email }, tickets, accommodations };
	})
	.post('/mytickets/transfers', async ctx => {
		const { tickets, orderToken, transferee } = validated(ctx, validateCustomerTransfer(ctx.request.body));
		const { sub } = validateOrderToken(orderToken);
		const { orders } = await transferTickets(tickets, transferee, sub);
		await notifyTransfer(ctx, orders[0], transferee);
		ctx.status = 201;
		ctx.body = {};
	});

apiRouter.get('/event-settings/:eventId', async ctx => {
	ctx.body = await getEventSettings(resourceId(ctx, 'eventId'));
});

const scannerStatuses: Record<string, number> = { GUEST_ALREADY_CHECKED_IN: 409, EVENT_NOT_ACTIVE: 410, EVENT_NOT_STARTED: 412, TICKET_NOT_ACTIVE: 423, GUEST_NOT_ACTIVE: 423 };
apiRouter.post('/check-ins', authorizeUser, requiresPermission('doorman'), async ctx => {
	const ticket = validated(ctx, validateToken(ctx.request.body, 'ticketToken'));
	try {
		ctx.body = await checkInWithTicket(ticket, ctx.state.user.id);
	} catch (e) {
		if (!isServiceError(e) || !scannerStatuses[e.code] || !isRecordLike(e.context)) throw e;
		ctx.status = scannerStatuses[e.code];
		ctx.body = e.context;
	}
});
apiRouter.post('/inspect', authorizeUser, requiresPermission('doorman'), async ctx => {
	ctx.body = await inspectTicket(validated(ctx, validateToken(ctx.request.body, 'ticketToken')));
});
apiRouter.post('/authenticate', async ctx => {
	const token = validated(ctx, validateToken(ctx.request.body, 'token'));
	ctx.body = await authenticateGoogleUser(token, { userAgent: ctx.get('user-agent'), ip: ctx.ip });
});
apiRouter.post('/refresh-access-token', async ctx => {
	const refreshToken = validated(ctx, validateToken(ctx.request.body, 'refreshToken'));
	try {
		const accessToken = await refreshAccessToken(refreshToken, { userAgent: ctx.get('user-agent'), ip: ctx.ip });
		ctx.status = 201;
		ctx.body = { accessToken };
	} catch (e) {
		if (isServiceError(e) && e.code === 'UNAUTHORIZED') throw ctx.throw(403);
		throw e;
	}
});
apiRouter.post('/errors', ctx => {
	const report = validated(ctx, validateClientError(ctx.request.body));
	ctx.state.log.error({ report }, 'Client error');
	ctx.status = 204;
});
export default apiRouter;
