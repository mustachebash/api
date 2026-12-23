import { validated, resourceId, created } from './shared.js';
import { validateFilters, validateProductCreate, validateProductUpdate } from '../utils/validation.js';
import Router from '@koa/router';
import { authorizeUser } from '../middleware/auth.js';
import { createProduct, getProducts, getProduct, updateProduct } from '../services/products.js';
import type { AppContext } from '../app.js';

const productsRouter = new Router<AppContext['state'], AppContext>({
	prefix: '/products'
});

productsRouter.use(authorizeUser);

productsRouter
	.get('/', async ctx => {
		ctx.body = await getProducts(validated(ctx, validateFilters('products', ctx.query)));
	})
	.post('/', async ctx => {
		const data = validated(ctx, validateProductCreate(ctx.request.body));

		const product = await createProduct(data);

		created(ctx, product.id);
		ctx.body = product;
	});

productsRouter
	.get('/:id', async ctx => {
		ctx.body = await getProduct(resourceId(ctx));
	})
	.patch('/:id', async ctx => {
		const data = validated(ctx, validateProductUpdate(ctx.request.body));

		ctx.body = await updateProduct(resourceId(ctx), { ...data, updatedBy: ctx.state.user.id });
	});

export default productsRouter;
