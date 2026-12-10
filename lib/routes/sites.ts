import Router from '@koa/router';
import { upsertEmailSubscriber } from '../services/email.js';
import { isRecordLike } from '../utils/type-guards.js';
import { AppContext } from '../index.js';

// TODO: make this configurable at some point
const EMAIL_LIST_ID = '90392ecd5e';

const sitesRouter = new Router<AppContext['state'], AppContext>({
	prefix: '/sites'
});

// Keeping this unti the front end is updated to hit a different route
sitesRouter.post('/:id/mailing-list', async ctx => {
	if (!isRecordLike(ctx.request.body)) throw ctx.throw(400);
	const { email, firstName, lastName } = ctx.request.body;
	if (typeof email !== 'string' || !email || typeof firstName !== 'string' || !firstName || typeof lastName !== 'string' || !lastName) throw ctx.throw(400);

	try {
		await upsertEmailSubscriber(EMAIL_LIST_ID, { email, firstName, lastName, tags: [`Site '${ctx.params.id}' Form Opt-In`] });

		return (ctx.status = 204);
	} catch (e) {
		if (e instanceof Error) throw ctx.throw(e);
		throw e;
	}
});

export default sitesRouter;
