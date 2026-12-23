import { resourceId } from './shared.js';
import Router from '@koa/router';
import { authorizeUser } from '../middleware/auth.js';
import { getUsers, getUser } from '../services/auth.js';
import type { AppContext } from '../app.js';

const usersRouter = new Router<AppContext['state'], AppContext>({
	prefix: '/users'
});

usersRouter.use(authorizeUser);

usersRouter.get('/', async ctx => {
	ctx.body = await getUsers();
});

usersRouter.get('/:id', async ctx => {
	ctx.body = await getUser(resourceId(ctx));
});

export default usersRouter;
