import { validated, resourceId, created } from './shared.js';
import { validateFilters, validateGuestCreate, validateGuestUpdate } from '../utils/validation.js';
import Router from '@koa/router';
import { authorizeUser, requiresPermission } from '../middleware/auth.js';
import { createGuest, getGuests, getGuest, updateGuest, archiveGuest } from '../services/guests.js';
import type { AppContext } from '../app.js';

const guestsRouter = new Router<AppContext['state'], AppContext>({
	prefix: '/guests'
});

guestsRouter.use(authorizeUser);

guestsRouter
	.get('/', async ctx => {
		ctx.body = await getGuests(validated(ctx, validateFilters('guests', ctx.query)));
	})
	.post('/', requiresPermission('write'), async ctx => {
		const data = validated(ctx, validateGuestCreate(ctx.request.body));

		const guest = await createGuest({ ...data, createdBy: ctx.state.user.id, createdReason: 'comp' });

		created(ctx, guest.id);
		ctx.body = guest;
	});

guestsRouter
	.get('/:id', async ctx => {
		ctx.body = await getGuest(resourceId(ctx));
	})
	.patch('/:id', async ctx => {
		const data = validated(ctx, validateGuestUpdate(ctx.request.body));

		ctx.body = await updateGuest(resourceId(ctx), { updatedBy: ctx.state.user.id, ...data });
	})
	.delete('/:id', async ctx => {
		ctx.body = await archiveGuest(resourceId(ctx), ctx.state.user.id);
	});

export default guestsRouter;
