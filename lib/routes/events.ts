import { validated, resourceId } from './shared.js';
import { validateFilters, validateEventCreate, validateEventUpdate } from '../utils/validation.js';
import Router from '@koa/router';
import { authorizeUser, requiresPermission } from '../middleware/auth.js';
import { getEvents, getEvent, createEvent, updateEvent, getEventSummary, getOpeningSales, getEventExtendedStats, getEventDailyTickets, getEventCheckins } from '../services/events.js';
import type { AppContext } from '../app.js';

const eventsRouter = new Router<AppContext['state'], AppContext>({
	prefix: '/events'
});

eventsRouter.use(authorizeUser);

eventsRouter
	.get('/', async ctx => {
		ctx.body = await getEvents(validated(ctx, validateFilters('events', ctx.query)));
	})
	.post('/', requiresPermission('admin'), async ctx => {
		const data = validated(ctx, validateEventCreate(ctx.request.body));

		ctx.body = await createEvent(data);
	});

eventsRouter
	.get('/:id', async ctx => {
		ctx.body = await getEvent(resourceId(ctx));
	})
	.patch('/:id', requiresPermission('admin'), async ctx => {
		const data = validated(ctx, validateEventUpdate(ctx.request.body));

		ctx.body = await updateEvent(resourceId(ctx), { ...data, updatedBy: ctx.state.user.id });
	});

eventsRouter.get('/:id/summary', async ctx => {
	ctx.body = (await getEventSummary(resourceId(ctx))) ?? ctx.throw(404);
});

eventsRouter.get('/:id/extended-stats', async ctx => {
	ctx.body = (await getEventExtendedStats(resourceId(ctx))) ?? ctx.throw(404);
});

eventsRouter.get('/:id/chart', async ctx => {
	const chartType = ctx.query.type;
	let chartData;
	switch (chartType) {
		case 'checkIns':
			chartData = await getEventCheckins(resourceId(ctx));
			break;

		case 'openingSales':
			chartData = await getOpeningSales(resourceId(ctx));
			break;

		case 'tickets':
		default:
			chartData = await getEventDailyTickets(resourceId(ctx));
			break;
	}

	if (!chartData) throw ctx.throw(404);

	ctx.body = chartData;
});

export default eventsRouter;
