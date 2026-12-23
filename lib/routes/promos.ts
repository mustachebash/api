import { validated, resourceId, created, EMAIL_LIST, EMAIL_TAG } from './shared.js';
import { validateFilters, validatePromoCreate } from '../utils/validation.js';
import Router from '@koa/router';
import { authorizeUser, requiresPermission } from '../middleware/auth.js';
import { createPromo, getPromos, getPromo, updatePromo } from '../services/promos.js';
import { createCompOrder, generateOrderToken } from '../services/orders.js';
import { getProduct } from '../services/products.js';
import { sendCompReceipt, upsertEmailSubscriber } from '../services/email.js';
import type { AppContext } from '../app.js';
import { withTransaction } from '../utils/db.js';

const promosRouter = new Router<AppContext['state'], AppContext>({ prefix: '/promos' });
promosRouter
	.get('/', authorizeUser, async ctx => {
		ctx.body = await getPromos(validated(ctx, validateFilters('promos', ctx.query)));
	})
	.post('/', authorizeUser, requiresPermission('write'), async ctx => {
		const input = validated(ctx, validatePromoCreate(ctx.request.body));
		const { promo, comp } = await withTransaction(async tx => {
			const promo = await createPromo(tx, { ...input, createdBy: ctx.state.user.id });
			const comp = promo.type === 'single-use' && promo.price === 0 ? await createCompOrder(tx, promo) : undefined;
			return { promo, comp };
		});
		if (comp) {
			const { firstName, lastName, orderId, email } = comp;
			try {
				const token = await generateOrderToken(orderId);
				sendCompReceipt(firstName, lastName, email, token);
			} catch (err) {
				ctx.state.log.error({ err, orderId }, 'Could not issue comp link');
			}
			void upsertEmailSubscriber(EMAIL_LIST, { email, firstName, lastName, tags: [EMAIL_TAG] });
		}
		created(ctx, promo.id);
		ctx.body = promo;
	});

promosRouter
	.get('/:id', async ctx => {
		const promo = await getPromo(resourceId(ctx));
		if (promo.type === 'single-use') {
			if (promo.status !== 'active') ctx.throw(410);
			const { id, price, description, name, status } = await getProduct(promo.productId);
			if (status !== 'active') ctx.throw(410);
			ctx.body = { ...promo, product: { id, price, description, name } };
		} else ctx.body = promo;
	})
	.delete('/:id', authorizeUser, requiresPermission('write'), async ctx => {
		ctx.body = await updatePromo(resourceId(ctx), { updatedBy: ctx.state.user.id, status: 'disabled' });
	});
export default promosRouter;
