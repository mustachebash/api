/**
 * Events Service
 * Handles all event actions
 * @type {Object}
 */
import { sql, type JSONValue } from '../utils/db.js';
import { v4 as uuidV4 } from 'uuid';
import { getProductAvailability } from './products.js';
import type { EventCreateInput } from '../utils/validation.js';

class EventsServiceError extends Error {
	code: string;
	context: unknown;

	constructor(message = 'An unknown error occured', code = 'UNKNOWN', context?: unknown) {
		super(message);

		this.name = this.constructor.name;
		this.code = code;
		this.context = context;

		Error.captureStackTrace(this, this.constructor);
	}
}

export type Event = {
	id: string;
	name: string;
	date: Date;
	status: string;
	created: Date;
	updated: Date;
	openingSales: Date | null;
	salesEnabled: boolean;
	maxCapacity: number | null;
	budget: number | null;
	alcoholRevenue: number | null;
	foodRevenue: number | null;
	meta: Record<string, unknown>;
};

type EventRow = Omit<Event, 'budget' | 'alcoholRevenue' | 'foodRevenue'> & {
	budget: string | null;
	alcoholRevenue: string | null;
	foodRevenue: string | null;
};

const eventColumns = ['id', 'name', 'date', 'status', 'created', 'updated', 'opening_sales', 'sales_enabled', 'max_capacity', 'budget', 'alcohol_revenue', 'food_revenue', 'meta'];

const convertNumericTypeToNumbers = (e: EventRow): Event => ({
	...e,
	budget: e.budget !== null ? Number(e.budget) : null,
	alcoholRevenue: e.alcoholRevenue !== null ? Number(e.alcoholRevenue) : null,
	foodRevenue: e.foodRevenue !== null ? Number(e.foodRevenue) : null
});

export async function getEvents({ status }: { status?: string } = {}): Promise<Event[]> {
	try {
		const events = await sql<EventRow[]>`
			SELECT ${sql(eventColumns)}
			FROM events
			${status ? sql`WHERE status = ${status}` : sql``}
		`;

		return events.map(convertNumericTypeToNumbers);
	} catch (e) {
		throw new EventsServiceError('Could not query events', 'UNKNOWN', e);
	}
}

export async function getEvent(id: string): Promise<Event> {
	let event: Event | undefined;
	try {
		[event] = (
			await sql<EventRow[]>`
			SELECT ${sql(eventColumns)}
			FROM events
			WHERE id = ${id}
		`
		).map(convertNumericTypeToNumbers);
	} catch (e) {
		throw new EventsServiceError('Could not query event', 'UNKNOWN', e);
	}

	if (!event) throw new EventsServiceError('Event not found', 'NOT_FOUND');

	return event;
}

export async function createEvent(newEvent: EventCreateInput): Promise<Event> {
	for (const u in newEvent) {
		// Fields whitelist
		if (!['id', 'date', 'name', 'openingSales', 'salesEnabled', 'maxCapacity', 'alcoholRevenue', 'foodRevenue', 'status', 'budget', 'meta'].includes(u))
			throw new EventsServiceError('Invalid event data', 'INVALID');
	}

	const event = {
		id: newEvent.id ?? uuidV4(),
		status: 'active',
		date: newEvent.date,
		name: newEvent.name,
		...(newEvent.openingSales !== undefined && { openingSales: newEvent.openingSales }),
		...(newEvent.salesEnabled !== undefined && { salesEnabled: newEvent.salesEnabled }),
		maxCapacity: newEvent.maxCapacity ?? null,
		budget: newEvent.budget ?? null,
		alcoholRevenue: newEvent.alcoholRevenue ?? null,
		foodRevenue: newEvent.foodRevenue ?? null,
		meta: sql.json({ ...newEvent.meta } as JSONValue)
	};

	try {
		const [createdEvent] = (
			await sql<EventRow[]>`
			INSERT INTO events ${sql(event)}
			RETURNING ${sql(eventColumns)}
		`
		).map(convertNumericTypeToNumbers);

		return createdEvent;
	} catch (e) {
		throw new EventsServiceError('Could not create event', 'UNKNOWN', e);
	}
}

export async function updateEvent(id: string, updates: Record<string, unknown>): Promise<Event> {
	for (const u in updates) {
		// Update whitelist
		if (!['date', 'name', 'openingSales', 'salesEnabled', 'maxCapacity', 'alcoholRevenue', 'foodRevenue', 'status', 'budget', 'meta', 'updatedBy'].includes(u))
			throw new EventsServiceError('Invalid event data', 'INVALID');
	}

	if (Object.keys(updates).length === 1 && updates.updatedBy) throw new EventsServiceError('Invalid event data', 'INVALID');

	let event: Event | undefined;
	try {
		[event] = (
			await sql<EventRow[]>`
			UPDATE events
			SET ${sql(updates)}, updated = now()
			WHERE id = ${id}
			RETURNING ${sql(eventColumns)}
		`
		).map(convertNumericTypeToNumbers);
	} catch (e) {
		throw new EventsServiceError('Could not update event', 'UNKNOWN', e);
	}

	if (!event) throw new EventsServiceError('Event not found', 'NOT_FOUND');

	return event;
}

type EventSettingsProduct = {
	id: string;
	name: string;
	description: string;
	price: string;
	status: string;
	eventId: string;
	admissionTier: string;
	type: string;
	availableFrom: string | null;
	availableUntil: string | null;
	nextTierProductId: string | null;
	meta: Record<string, unknown>;
};

type EventSettings = {
	id: string;
	name: string;
	date: Date;
	openingSales: Date | null;
	salesEnabled: boolean;
	meta: Record<string, unknown>;
	products: EventSettingsProduct[];
};

// !!! THIS GETS EXPOSED PUBLICLY
export async function getEventSettings(id: string): Promise<EventSettings> {
	let event: EventSettings | undefined;
	try {
		[event] = await sql<EventSettings[]>`
			SELECT
				e.id,
				e.name,
				e.date,
				e.opening_sales,
				e.sales_enabled,
				e.meta,
				COALESCE(
					ARRAY_AGG(
						JSON_BUILD_OBJECT(
							'id', p.id,
							'name', p.name,
							'description', p.description,
							'price', p.price,
							'status', p.status,
							'eventId', p.event_id,
							'admissionTier', p.admission_tier,
							'type', p.type,
							'availableFrom', p.available_from AT TIME ZONE 'UTC',
							'availableUntil', p.available_until AT TIME ZONE 'UTC',
							'nextTierProductId', p.next_tier_product_id,
							'meta', p.meta
						)
					) FILTER (WHERE p.id IS NOT NULL),
					'{}'::json[]
				) as products
			FROM events as e
			LEFT JOIN products p
				ON p.event_id = e.id
				AND p.promo = false
				AND p.admission_tier in ('general', 'vip')
			WHERE e.id = ${id}
			GROUP BY e.id
		`;
	} catch (e) {
		throw new EventsServiceError('Could not query event', 'UNKNOWN', e);
	}

	if (!event) throw new EventsServiceError('Event not found', 'NOT_FOUND');

	// Older storefronts read the sale window from metadata and hide archived products.
	const now = Date.now();
	event.products = event.products.map(product => {
		const { start, end } = getProductAvailability({
			availableFrom: product.availableFrom === null ? null : new Date(product.availableFrom),
			availableUntil: product.availableUntil === null ? null : new Date(product.availableUntil),
			meta: product.meta
		});
		return {
			...product,
			status: product.status === 'active' && end !== null && end <= now ? 'archived' : product.status,
			meta: {
				...product.meta,
				...(start !== null && { saleStartsAt: new Date(start).toISOString() }),
				...(end !== null && { saleEndsAt: new Date(end).toISOString() }),
				...(product.nextTierProductId !== null && { nextTierProductId: product.nextTierProductId })
			}
		};
	});
	return event;
}

type EventSummaryRow = {
	eventId: string;
	totalGuests: string;
	totalPaidGuests: string;
	totalCompedGuests: string;
	totalVipGuests: string;
	guestsToday: string;
	checkedIn: string;
};

type EventSummary = {
	eventId: string;
	totalGuests: number;
	totalPaidGuests: number;
	totalCompedGuests: number;
	totalVipGuests: number;
	guestsToday: number;
	checkedIn: number;
};

export async function getEventSummary(id: string): Promise<EventSummary> {
	try {
		const [summary] = (
			await sql<EventSummaryRow[]>`
			SELECT
				e.id as event_id,
				count(g.id) FILTER (WHERE g.status <> 'archived') as total_guests,
				count(g.id) FILTER (WHERE g.status <> 'archived' AND g.created_reason != 'comp') as total_paid_guests,
				count(g.id) FILTER (WHERE g.created_reason = 'comp') as total_comped_guests,
				count(g.id) FILTER (WHERE g.admission_tier = 'vip') as total_vip_guests,
				count(g.id) FILTER (
					WHERE (g.created AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::date = (now() AT TIME ZONE 'America/Los_Angeles')::date
					AND g.created_reason = 'purchase'
					) as guests_today,
				count(g.id) FILTER (WHERE g.status = 'checked_in') as checked_in
			FROM events as e
			LEFT JOIN guests as g
				ON g.event_id = e.id
			WHERE e.id = ${id}
			GROUP BY e.id
		`
		).map(
			(s): EventSummary => ({
				...s,
				totalGuests: Number(s.totalGuests),
				totalPaidGuests: Number(s.totalPaidGuests),
				totalCompedGuests: Number(s.totalCompedGuests),
				totalVipGuests: Number(s.totalVipGuests),
				guestsToday: Number(s.guestsToday),
				checkedIn: Number(s.checkedIn)
			})
		);

		return summary;
	} catch (e) {
		throw new EventsServiceError('Could not query event summary', 'UNKNOWN', e);
	}
}

type EventExtendedStatsRow = {
	eventId: string;
	eventBudget: string | null;
	eventMaxCapacity: number | null;
	alcoholRevenue: string | null;
	foodRevenue: string | null;
	salesTiers: { name: string; quantity: string; price: string }[];
	totalRevenue: string | null;
	totalPromoRevenue: string | null;
	revenueToday: string;
	promoRevenueToday: string;
};

type EventExtendedStats = {
	eventId: string;
	eventBudget: number;
	eventMaxCapacity: number | null;
	alcoholRevenue: number;
	foodRevenue: number;
	salesTiers: { name: string; quantity: string; price: string }[];
	totalRevenue: number;
	totalPromoRevenue: number;
	revenueToday: number;
	promoRevenueToday: number;
};

export async function getEventExtendedStats(id: string): Promise<EventExtendedStats> {
	try {
		const [extendedStats] = (
			await sql<EventExtendedStatsRow[]>`
				WITH ValidOrders AS (
					SELECT
						o.id,
						o.amount,
						o.promo_id,
						o.created
					FROM orders AS o
					WHERE (o.status = 'complete' OR (o.status = 'transferred' AND o.amount <> 0))
						AND o.amount IS NOT NULL
				),
				OrderItemsWithEffectivePricing AS (
					SELECT
						vo.id AS order_id,
						vo.amount,
						vo.promo_id,
						vo.created,
						p.event_id,
						p.name,
						p.price,
						p.promo,
						i.quantity,
						CASE
							WHEN vo.promo_id IS NOT NULL AND pr.product_id = p.id THEN
								CASE
									WHEN pr.price IS NOT NULL THEN pr.price
									WHEN pr.flat_discount IS NOT NULL THEN GREATEST(p.price - pr.flat_discount, 0)
									WHEN pr.percent_discount IS NOT NULL THEN ROUND((p.price - (p.price * (pr.percent_discount / 100)))::numeric, 2)
									ELSE p.price
								END
							ELSE p.price
						END AS effective_price
					FROM ValidOrders AS vo
					JOIN order_items AS i
						ON i.order_id = vo.id
					JOIN products AS p
						ON p.id = i.product_id
					LEFT JOIN promos AS pr
						ON pr.id = vo.promo_id
					WHERE p.admission_tier IN ('general', 'vip')
				),
				OrderEffectiveSubtotals AS (
					SELECT
						order_id,
						SUM(effective_price * quantity) AS order_effective_subtotal
					FROM OrderItemsWithEffectivePricing
					GROUP BY order_id
				),
				EventOrderEffectiveSubtotals AS (
					SELECT
						event_id,
						order_id,
						SUM(effective_price * quantity) AS event_effective_subtotal
					FROM OrderItemsWithEffectivePricing
					GROUP BY event_id, order_id
				),
				EventAttributedOrderRevenue AS (
					SELECT
						eoes.event_id,
						eoes.order_id,
						vo.promo_id,
						vo.created,
						eoes.event_effective_subtotal AS attributed_revenue
					FROM EventOrderEffectiveSubtotals AS eoes
					JOIN OrderEffectiveSubtotals AS oes
						ON oes.order_id = eoes.order_id
					JOIN ValidOrders AS vo
						ON vo.id = eoes.order_id
				),
				ProductAggregation AS (
					SELECT
						event_id,
						name,
						price,
						promo,
						SUM(quantity) AS total_quantity
					FROM OrderItemsWithEffectivePricing
					WHERE event_id = ${id}
					GROUP BY event_id, name, price, promo
				),
				OrdersAggregation AS (
					SELECT
						event_id,
						SUM(attributed_revenue) FILTER (WHERE promo_id IS NULL) AS total_revenue,
						SUM(attributed_revenue) FILTER (WHERE promo_id IS NOT NULL) AS total_promo_revenue
					FROM EventAttributedOrderRevenue
					WHERE event_id = ${id}
					GROUP BY event_id
				),
				OrdersAggregationToday AS (
					SELECT
						event_id,
						SUM(attributed_revenue) FILTER (WHERE promo_id IS NULL) as total_revenue,
						SUM(attributed_revenue) FILTER (WHERE promo_id IS NOT NULL) as total_promo_revenue
					FROM EventAttributedOrderRevenue
					WHERE event_id = ${id}
						AND (created AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::date = (now() AT TIME ZONE 'America/Los_Angeles')::date
					GROUP BY event_id
				)
				SELECT
					e.id as event_id,
					e.budget as event_budget,
					e.max_capacity as event_max_capacity,
					e.alcohol_revenue as alcohol_revenue,
					e.food_revenue as food_revenue,
					COALESCE(
						ARRAY_AGG(
							JSON_BUILD_OBJECT(
								'name', pa.name,
								'quantity', pa.total_quantity,
								'price', pa.price
							)
						) FILTER (WHERE NOT pa.promo),
						'{}'::json[]
					) as sales_tiers,
					COALESCE(MAX(oa.total_revenue), 0) as total_revenue,
					COALESCE(MAX(oa.total_promo_revenue), 0) as total_promo_revenue,
					COALESCE(MAX(oat.total_revenue), 0) as revenue_today,
					COALESCE(MAX(oat.total_promo_revenue), 0) as promo_revenue_today
				FROM events as e
				LEFT JOIN ProductAggregation as pa
					ON e.id = pa.event_id
				LEFT JOIN OrdersAggregation as oa
					ON e.id = oa.event_id
				LEFT JOIN OrdersAggregationToday as oat
					ON e.id = oat.event_id
				WHERE e.id = ${id}
				GROUP BY e.id
			`
		).map(
			({ revenueToday, promoRevenueToday, totalRevenue, totalPromoRevenue, eventBudget, alcoholRevenue, foodRevenue, ...rest }): EventExtendedStats => ({
				...rest,
				revenueToday: Number(revenueToday),
				promoRevenueToday: Number(promoRevenueToday),
				totalRevenue: Number(totalRevenue),
				totalPromoRevenue: Number(totalPromoRevenue),
				eventBudget: Number(eventBudget),
				alcoholRevenue: Number(alcoholRevenue),
				foodRevenue: Number(foodRevenue)
			})
		);

		return extendedStats;
	} catch (e) {
		throw new EventsServiceError('Could not query event extended stats', 'UNKNOWN', e);
	}
}

export async function getEventDailyTickets(id: string): Promise<{ date: Date; tickets: number }[]> {
	try {
		const chart = (
			await sql<{ date: Date; tickets: string }[]>`
			SELECT
				(o.created AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::DATE AS date,
				SUM(oi.quantity) as tickets
			FROM orders AS o
			LEFT JOIN order_items AS oi
				ON o.id = oi.order_id
			LEFT JOIN products AS p
				ON oi.product_id = p.id
			WHERE p.event_id = ${id}
			AND o.status != 'canceled'
			AND o.amount > 0
			GROUP BY date
			ORDER BY 1 ASC;
		`
		).map(row => ({
			...row,
			tickets: Number(row.tickets)
		}));

		return chart;
	} catch (e) {
		throw new EventsServiceError('Could not query event extended stats', 'UNKNOWN', e);
	}
}

export async function getOpeningSales(id: string): Promise<{ minuteCreated: string; tickets: number }[]> {
	try {
		const chart = (
			await sql<{ minuteCreated: string; tickets: string }[]>`
			SELECT
				DATE_TRUNC('minute', (o.created AT TIME ZONE 'UTC')) AS minute_created,
				SUM(oi.quantity) as tickets
			FROM orders AS o
			LEFT JOIN order_items AS oi
				ON o.id = oi.order_id
			LEFT JOIN products AS p
				ON oi.product_id = p.id
			LEFT JOIN events AS e
				ON p.event_id = e.id
			WHERE
				p.event_id = ${id}
				AND (o.created AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::DATE = (e.opening_sales AT TIME ZONE 'UTC' AT TIME ZONE 'America/Los_Angeles')::DATE
			GROUP BY minute_created
			ORDER BY 1 ASC;
		`
		).map(row => ({
			...row,
			tickets: Number(row.tickets)
		}));

		return chart;
	} catch (e) {
		throw new EventsServiceError('Could not query event extended stats', 'UNKNOWN', e);
	}
}

export async function getEventCheckins(id: string): Promise<{ minuteCheckedIn: string; checkins: number }[]> {
	try {
		const chart = (
			await sql<{ minuteCheckedIn: string; checkins: string }[]>`
			SELECT
				date_bin('15 minutes', (g.check_in_time AT TIME ZONE 'UTC'), TIMESTAMP '2010-01-01') AS minute_checked_in,
				count(g.id) as checkins
			FROM guests AS g
			WHERE g.event_id = ${id}
			AND g.status = 'checked_in'
			GROUP BY minute_checked_in
			ORDER BY 1 ASC;
		`
		).map(row => ({
			...row,
			checkins: Number(row.checkins)
		}));

		return chart;
	} catch (e) {
		throw new EventsServiceError('Could not query event extended stats', 'UNKNOWN', e);
	}
}
