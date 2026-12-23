import { validated, resourceId, created, EMAIL_LIST, EMAIL_TAG, notifyTransfer } from './shared.js';
import { validateFilters, validateOrderCreate, validateTransferTickets } from '../utils/validation.js';
import Router from '@koa/router';
import { authorizeUser, requiresPermission } from '../middleware/auth.js';
import { getOrderTickets, transferTickets } from '../services/tickets.js';
import { createOrder, getOrders, getOrder, getOrderTransfers, refundOrder, generateOrderToken } from '../services/orders.js';
import { sendReceipt, upsertEmailSubscriber, sendUpgradeReceipt } from '../services/email.js';
import { getTransactions } from '../services/transactions.js';
import type { AppContext } from '../app.js';

const ordersRouter = new Router<AppContext['state'], AppContext>({ prefix: '/orders' });
ordersRouter
	.get('/', authorizeUser, async ctx => {
		ctx.body = await getOrders(validated(ctx, validateFilters('orders', ctx.query)));
	})
	.post('/', async ctx => {
		const input = validated(ctx, validateOrderCreate(ctx.request.body));
		const { order, transaction, customer } = await createOrder(input);
		const { email, firstName, lastName } = customer;
		let orderToken: string | undefined;
		if (input.targetGuestId) {
			sendUpgradeReceipt(firstName, lastName, email, transaction.processorTransactionId, order.id, order.amount);
		} else {
			try {
				orderToken = await generateOrderToken(order.id);
				sendReceipt(firstName, lastName, email, transaction.processorTransactionId, order.id, orderToken, order.amount);
			} catch (err) {
				ctx.state.log.error({ err, orderId: order.id }, 'Could not issue order link');
			}
			const tags = [EMAIL_TAG];
			if (input.marketingOptIn) tags.push('Partner Marketing');
			void upsertEmailSubscriber(EMAIL_LIST, { email, firstName, lastName, tags });
		}
		created(ctx, order.id);
		ctx.body = { confirmationId: transaction.processorTransactionId, orderId: order.id, token: orderToken };
	});

ordersRouter
	.get('/:id', authorizeUser, async ctx => {
		ctx.body = await getOrder(resourceId(ctx));
	})
	.delete('/:id', authorizeUser, async ctx => {
		await refundOrder(resourceId(ctx));
		ctx.status = 204;
	});

ordersRouter.get('/:id/tickets', authorizeUser, async ctx => {
	ctx.body = await getOrderTickets(resourceId(ctx));
});
ordersRouter.get('/:id/token', authorizeUser, async ctx => {
	const id = resourceId(ctx);
	ctx.body = { id, token: await generateOrderToken(id) };
});
ordersRouter.get('/:id/transactions', authorizeUser, async ctx => {
	ctx.body = await getTransactions({ orderId: resourceId(ctx) });
});
ordersRouter
	.get('/:id/transfers', authorizeUser, async ctx => {
		ctx.body = await getOrderTransfers(resourceId(ctx));
	})
	.post('/:id/transfers', authorizeUser, requiresPermission('write'), async ctx => {
		const { transferee, guestIds } = validated(ctx, validateTransferTickets(ctx.request.body));
		const orderId = resourceId(ctx);
		const result = await transferTickets(
			guestIds.map(id => ({ id, orderId })),
			transferee
		);
		const [order] = result.orders;
		await notifyTransfer(ctx, order, result.transferee);
		created(ctx, order.id);
		ctx.body = {};
	});
export default ordersRouter;
