import Router from '@koa/router';
import { upsertEmailSubscriber } from '../services/email.js';
import { validateCustomerCreate } from '../utils/validation.js';
import type { AppContext } from '../app.js';
import { validated, EMAIL_LIST } from './shared.js';

const sitesRouter = new Router<AppContext['state'], AppContext>({ prefix: '/sites' });
sitesRouter.post('/:id/mailing-list', async ctx => {
	const { email, firstName, lastName } = validated(ctx, validateCustomerCreate(ctx.request.body));
	await upsertEmailSubscriber(EMAIL_LIST, { email, firstName, lastName, tags: [`Site '${ctx.params.id}' Form Opt-In`] });
	ctx.status = 204;
});
export default sitesRouter;
