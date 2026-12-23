import { validated, resourceId } from './shared.js';
import { validateFilters } from '../utils/validation.js';
import Router from '@koa/router';
import { authorizeUser } from '../middleware/auth.js';
import { getTransactions, getTransaction, getTransactionProcessorDetails } from '../services/transactions.js';
import type { AppContext } from '../app.js';

const transactionsRouter = new Router<AppContext['state'], AppContext>({
	prefix: '/transactions'
});

transactionsRouter.get('/', authorizeUser, async ctx => {
	ctx.body = await getTransactions(validated(ctx, validateFilters('transactions', ctx.query)));
});

transactionsRouter.get('/:id', authorizeUser, async ctx => {
	ctx.body = await getTransaction(resourceId(ctx));
});

transactionsRouter.get('/:id/processor-details', authorizeUser, async ctx => {
	ctx.body = await getTransactionProcessorDetails(resourceId(ctx));
});

export default transactionsRouter;
