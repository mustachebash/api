import { validated, resourceId, created } from './shared.js';
import Router from '@koa/router';
import type { AppContext } from '../app.js';
import { authorizeUser, requiresPermission } from '../middleware/auth.js';
import { createCustomer, getCustomers, getCustomer } from '../services/customers.js';
import { validateCustomerCreate } from '../utils/validation.js';

const customersRouter = new Router<AppContext['state'], AppContext>({
	prefix: '/customers'
});

customersRouter
	.get('/', authorizeUser, async ctx => {
		ctx.body = await getCustomers();
	})
	.post('/', authorizeUser, requiresPermission('admin'), async ctx => {
		const data = validated(ctx, validateCustomerCreate(ctx.request.body));

		const customer = await createCustomer(data);

		created(ctx, customer.id);
		ctx.body = customer;
	});

customersRouter

	.get('/:id', authorizeUser, async ctx => {
		ctx.body = await getCustomer(resourceId(ctx));
	})
	.delete('/:id', authorizeUser, requiresPermission('admin'), ctx => {
		// V1 has never supported customer deletion. There is no customer status column.
		ctx.throw(400);
	});
export default customersRouter;
