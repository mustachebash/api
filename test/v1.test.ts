import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import router from '../lib/routes/index.js';
import { sql } from '../lib/utils/db.js';
import { jwt as secrets } from '../lib/config.js';
import { isRecordLike } from '../lib/utils/type-guards.js';
import { syncProductAvailability } from '../lib/services/products.js';
import { mail, payments, contact } from './providers.js';
import { authorization, admin, writer, reader, door, event, product, next, staff, unknown, purchase, promo, request, expect, list, object, post, buy, get, patch, field } from './harness.js';

test('the nine public routes are deliberate and every other registered endpoint rejects anonymous callers', async () => {
	const open = new Set([
		'GET /event-settings/:eventId',
		'GET /promos/:id',
		'POST /orders',
		'GET /mytickets',
		'POST /mytickets/transfers',
		'POST /sites/:id/mailing-list',
		'POST /errors',
		'POST /authenticate',
		'POST /refresh-access-token'
	]);
	let count = 0;
	for (const layer of router.stack) {
		for (const method of layer.methods.filter(m => m !== 'HEAD')) {
			count++;
			const path = String(layer.path).replace(/^\/v1/, '').replace(/\/$/, '');
			if (open.delete(`${method} ${path}`)) continue;
			await expect(method, path.replace(':id', unknown), 403);
		}
	}
	assert.deepEqual([...open], []);
	assert.equal(count, 47);
});

test('Google organization check, staff profile, signed lifetimes and revocable refresh', async () => {
	const login = (token: string, status = 200) => expect('POST', '/authenticate', status, { authority: 'google', token });
	await login('external', 401);
	await login('bad', 401);
	await expect('POST', '/authenticate', 400, { authority: 'other', token: 'bad' });
	const result = await object(await login('staff'));
	const access = field(result, 'accessToken'),
		refresh = field(result, 'refreshToken');
	const payload = jwt.verify(access, secrets.secret);
	assert(typeof payload === 'object' && payload.exp && payload.iat);
	assert.equal(payload.exp - payload.iat, 1200);
	const refreshClaims = jwt.verify(refresh, secrets.secret, { audience: 'mustachebash-refresh' });
	assert(typeof refreshClaims === 'object' && refreshClaims.exp && refreshClaims.iat);
	assert.equal(refreshClaims.exp - refreshClaims.iat, 30 * 86400);
	const user = await get('/users/' + staff, 'Bearer ' + access);
	assert.equal(user.role, 'admin');
	assert(!('password' in user || 'subClaim' in user));
	assert.deepEqual(await list('/users'), [user]);
	const token = await object(await expect('POST', '/refresh-access-token', 201, { refreshToken: refresh }));
	await get('/users/' + staff, 'Bearer ' + token.accessToken);
	await sql`DELETE FROM refresh_tokens WHERE user_id=${staff}`;
	await expect('POST', '/refresh-access-token', 403, { refreshToken: refresh });
	await expect('POST', '/refresh-access-token', 403, { refreshToken: access });
	await expect('POST', '/refresh-access-token', 400, {});
	await login('new-user');
	assert.equal((await list('/users')).find(u => u.username === contact.email)?.role, 'read');
	await sql`UPDATE users SET status='archived' WHERE id=${staff}`;
	await login('staff', 401);
});

test('role boundaries, malformed authorization and non-disclosing errors', async () => {
	for (const header of ['Basic abc', admin + ' extra', 'Bearer']) await expect('GET', '/events', 403, undefined, header);
	for (const header of ['Bearer bogus', authorization('unknown')]) await expect('GET', '/events', 401, undefined, header);
	for (const endpoint of ['/events', '/customers']) await expect('POST', endpoint, 403, {}, writer);
	for (const endpoint of ['/guests', '/promos', `/orders/${unknown}/transfers`]) await expect('POST', endpoint, 403, {}, reader);
	await expect('PATCH', '/events/' + event, 403, {}, writer);
	await expect('DELETE', '/promos/' + unknown, 403, undefined, reader);
	await expect('DELETE', '/customers/' + unknown, 403, undefined, writer);
	for (const path of ['events', 'customers', 'users', 'transactions', 'guests', 'orders', 'products', 'promos', 'event-settings']) {
		await expect('GET', `/${path}/${unknown}`, 404, undefined, admin);
		await expect('GET', `/${path}/invalid`, 400, undefined, admin);
	}
	for (const path of ['guests?eventId=bad', 'orders?orderBy=bogus', 'transactions?limit=-5', 'products?type=x', 'events?status=x', 'orders?sort=asc&sort=desc'])
		await expect('GET', '/' + path, 400, undefined, admin);
	await expect('GET', '/absent', 404);
	await expect('POST', '/orders', 400, '{"broken":');
	for (const path of ['/guests', '/products', '/customers', '/events', '/promos', '/orders', '/errors', '/authenticate', '/inspect', '/check-ins', '/mytickets/transfers'])
		await expect('POST', path, 400, [], admin);
});

test('website CORS, error reporting and opt-in isolate provider failures', async () => {
	const url = '/event-settings/' + event;
	const origin = 'https://mustachebash.com';
	const response = await request('OPTIONS', url, undefined, undefined, { origin, 'Access-Control-Request-Method': 'GET' });
	assert.equal(response.status, 204);
	assert.equal(response.headers.get('access-control-allow-origin'), origin);
	assert.equal((await request('GET', url, undefined, undefined, { origin: 'https://example.invalid' })).headers.get('access-control-allow-origin'), null);
	await expect('POST', '/errors', 204, { message: 'Fixture error', name: 'TypeError', lineno: 23, colno: 7, path: '/my-tickets?t=redacted' });
	const site = '/sites/mustachebash.com/mailing-list';
	await expect('POST', site, 400, { email: 'bad' });
	await expect('POST', site, 204, contact);
	assert.equal(mail.subscriptions.length, 2);
	assert.match(mail.subscriptions[0], /subscribed/);
	assert.match(mail.subscriptions[1], /Form Opt-In/);
	mail.fail = true;
	await expect('POST', site, 204, contact);
	assert.equal(mail.subscriptions.length, 3);
});

test('event, product and public settings round-trip. Dates and money keep their wire types', async () => {
	const input = { name: 'Second', date: '2030-05-10T20:00:00Z', budget: 4500.5, salesEnabled: true };
	await expect('POST', '/events', 400, { ...input, date: {} }, admin);
	const created = await object(await expect('POST', '/events', 200, input, admin));
	assert.equal(created.budget, input.budget);
	const id = field(created, 'id');
	assert.equal((await list('/events?status=active')).length, 2);
	assert.deepEqual(await get('/events/' + id, reader), created);
	const updated = await patch('/events/' + id, { meta: { city: 'SD' }, foodRevenue: 10.75, openingSales: null });
	assert.equal(updated.foodRevenue, 10.75);
	assert.deepEqual(updated.meta, { city: 'SD' });
	assert.deepEqual((await get('/event-settings/' + id)).products, []);
	const basic = { eventId: id, name: 'Tier', description: 'Admission', type: 'ticket', price: 50.25, admissionTier: 'vip' };
	const inputs = { ...basic, availableFrom: '2028-02-01T00:00:00-08:00', availableUntil: '2028-03-01T08:00:00Z' };
	const ticket = await post('/products', inputs, reader);
	assert.equal(ticket.status, 'inactive');
	assert.equal(ticket.availableFrom, '2028-02-01T08:00:00.000Z');
	assert.equal(ticket.price, basic.price);
	const path = '/products/' + ticket.id;
	assert.deepEqual(await get(path, reader), ticket);
	await patch(path, { status: 'active', price: 61, meta: { note: 'tier' } }, reader);
	await expect('PATCH', path, 400, { availableFrom: '2030-01-01T00:00:00Z' }, reader);
	await expect('PATCH', path, 400, { availableUntil: '2029-01-01' }, reader);
	await expect('PATCH', path, 400, { nextTierProductId: ticket.id }, reader);
	await post('/products', { ...basic, promo: true }, admin);
	assert.equal((await list('/products?eventId=' + id)).length, 2);
	const settings = await get('/event-settings/' + id);
	assert(!('budget' in settings));
	assert(Array.isArray(settings.products) && settings.products.length === 1);
	assert.equal(settings.products[0].price, 61);
	assert.equal(settings.products[0].meta.saleStartsAt, ticket.availableFrom);
});

test('customer creation, detail and unsupported deletion leave history intact', async () => {
	const customer = await post('/customers', contact, admin);
	assert.deepEqual(await list('/customers'), [customer]);
	const path = '/customers/' + customer.id;
	await expect('POST', '/customers', 400, contact, admin);
	await expect('DELETE', path, 400, undefined, admin);
	assert.deepEqual(await get(path, reader), customer);
});

test('staff guest management, filters, check-in timestamps and archive', async () => {
	const guest = await post('/guests', { ...contact, eventId: event, admissionTier: 'stachepass' }, writer);
	assert.equal(guest.createdReason, 'comp');
	assert(!('ticketSeed' in guest));
	assert.deepEqual(await list(`/guests?eventId=${event}&createdReason=comp&limit=1&orderBy=lastName&sort=asc`), [guest]);
	const path = '/guests/' + guest.id;
	assert.deepEqual(await get(path, reader), guest);
	const checked = await patch(path, { status: 'checked_in', meta: { comment: 'arrived' } }, reader);
	assert(checked.checkInTime);
	assert.equal((await patch(path, { status: 'active', firstName: 'Joseph' }, reader)).checkInTime, null);
	await expect('PATCH', path, 400, { status: 'archived' }, reader);
	assert.equal((await object(await expect('DELETE', path, 200, undefined, reader))).status, 'archived');
});

test('paid checkout immediately exposes the same tickets to receipt, legacy link, admin and scanner', async () => {
	const { id, token, confirmation } = await buy({ customer: { ...contact, marketingOptIn: true }, cart: [{ productId: product, quantity: 2 }] });
	assert.equal(payments.sales[0].amount, '100.5');
	assert.equal(payments.sales[0].deviceData, purchase.deviceData);
	assert.equal(confirmation, 'sale-1');
	const path = '/orders/' + id;
	const order = await get(path, reader);
	assert.equal(order.amount, 100.5);
	assert.deepEqual(order.items, [{ productId: product, quantity: 2 }]);
	assert.equal((await list('/orders?eventId=' + event))[0].customerEmail, contact.email);
	assert.equal((await list('/orders?productId=' + product))[0].id, id);
	assert.deepEqual(await get(path + '/token', reader), { id, token });
	const tickets = await list(path + '/tickets');
	assert.equal(tickets.length, 2);
	const legacy = jwt.sign({ iss: 'mustachebash', aud: 'tickets', iat: 1600000000, sub: id }, secrets.orderSecret);
	const page = await get('/mytickets?t=' + legacy);
	assert.deepEqual(page, await get('/mytickets?t=' + token));
	assert.deepEqual(page.customer, contact);
	assert(Array.isArray(page.tickets) && page.tickets.length === 2);
	assert.match(field(tickets[0], 'qrPayload'), /^[0-9a-f]{24}$/);
	assert(page.tickets.some(t => isRecordLike(t) && t.qrPayload === tickets[0].qrPayload));
	assert.equal(mail.messages.length, 1);
	assert(String(mail.messages[0].get('html')).includes('/my-tickets?t=' + token));
	assert.match(mail.subscriptions[1], /Partner Marketing/);
	const [transaction] = await list(path + '/transactions');
	assert.equal(transaction.amount, 100.5);
	assert.deepEqual(await list('/transactions?orderId=' + id), [transaction]);
	assert.deepEqual(await get('/transactions/' + transaction.id, reader), transaction);
	assert.equal((await get(`/transactions/${transaction.id}/processor-details`, reader)).id, confirmation);
	payments.failFind = true;
	await expect('GET', `/transactions/${transaction.id}/processor-details`, 500, undefined, reader);
	const stats = '/events/' + event;
	assert.equal((await get(stats + '/summary', reader)).totalPaidGuests, 2);
	assert.equal((await get(stats + '/extended-stats', reader)).totalRevenue, 100.5);
	for (const type of ['tickets', 'openingSales']) assert.equal((await list(stats + '/chart?type=' + type))[0].tickets, 2);
	const scan = { ticketToken: tickets[0].qrPayload };
	const inspect = await object(await expect('POST', '/inspect', 200, scan, door));
	assert.equal(inspect.id, tickets[0].id);
	assert.equal(inspect.createdReason, 'purchase');
	const scans = await Promise.all([request('POST', '/check-ins', scan, door), request('POST', '/check-ins', scan, door)]);
	assert.deepEqual(scans.map(r => r.status).sort(), [200, 409]);
	for (const result of scans) {
		const body = await object(result);
		assert.equal(body.status, result.status === 200 ? 'active' : 'checked_in');
		assert.equal(body.id, inspect.id);
	}
	assert.equal((await list(stats + '/chart?type=checkIns'))[0].checkins, 1);
	assert.equal((await get(stats + '/summary', reader)).checkedIn, 1);
});

test('validation and availability prevent charges. Provider failures roll back tier, promo, guests, customer and ledger', async () => {
	const discount = await post('/promos', promo, writer);
	await patch('/products/' + product, { maxQuantity: 1, nextTierProductId: next });
	for (const body of [
		{ cart: [] },
		{ cart: [...purchase.cart, ...purchase.cart] },
		{ customer: { ...contact, email: 'bad' } },
		{ deviceData: 23 },
		{ cart: [{ productId: product, quantity: 1.5 }] },
		{ cart: [{ productId: product, quantity: 5 }] },
		{ promoId: discount.id, cart: [{ productId: product, quantity: 3 }] }
	])
		await expect('POST', '/orders', 400, { ...purchase, ...body });
	await expect('POST', '/orders', 410, { ...purchase, cart: [{ productId: next, quantity: 1 }] });
	assert.equal(payments.sales.length, 0);
	payments.decline = true;
	for (const paymentMethodNonce of ['declined', 'exception']) {
		const response = await expect('POST', '/orders', 500, { ...purchase, paymentMethodNonce, promoId: discount.id });
		assert.equal(await response.text(), 'Internal Server Error');
	}
	assert.equal((await get('/products/' + product, reader)).status, 'active');
	assert.equal((await get('/products/' + next, reader)).status, 'inactive');
	assert.equal((await get('/promos/' + discount.id)).status, 'active');
	for (const path of ['/orders', '/transactions', '/customers', '/guests']) assert.deepEqual(await list(path), []);
	assert.equal(mail.messages.length, 0);
});

test('single-use promo is claimed once under concurrent checkout and accepted on the last cart over the tier cap', async () => {
	const discount = await post('/promos', promo, writer);
	const path = '/promos/' + discount.id;
	assert.equal((await get(path)).productId, product);
	assert.equal((await list('/promos?eventId=' + event)).length, 1);
	await patch('/products/' + product, { maxQuantity: 1, nextTierProductId: next });
	const data = { ...purchase, promoId: discount.id, cart: [{ productId: product, quantity: 2 }] };
	const results = await Promise.all([request('POST', '/orders', data), request('POST', '/orders', data)]);
	assert.deepEqual(results.map(r => r.status).sort(), [201, 410]);
	assert.equal(payments.sales.length, 1);
	assert.equal(payments.sales[0].amount, '70');
	assert.equal((await list('/guests')).length, 2);
	await expect('GET', path, 410);
	assert.equal((await get('/products/' + product, reader)).status, 'archived');
	assert.equal((await get('/products/' + next, reader)).status, 'active');
	const { meta } = await get('/event-settings/' + event);
	assert(isRecordLike(meta) && meta.currentTicket === next);
	assert.equal((await get(`/events/${event}/extended-stats`, reader)).totalPromoRevenue, 70);
});

test('coupon discounts round per item. Usage limits serialize buyers and disabled promos cannot be redeemed', async () => {
	const coupon = { type: 'coupon', productId: product, percentDiscount: 10, maxUses: 1 };
	await expect('POST', '/promos', 400, { ...coupon, flatDiscount: 4 }, writer);
	const { id } = await post('/promos', coupon, writer);
	const checkout = () => request('POST', '/orders', { ...purchase, promoId: id });
	const results = await Promise.all([checkout(), checkout()]);
	assert.deepEqual(results.map(r => r.status).sort(), [201, 410]);
	assert.equal(payments.sales[0].amount, '45.23');
	const flat = await post('/promos', { type: 'coupon', productId: product, flatDiscount: 5 }, writer);
	await buy({ promoId: flat.id });
	assert.equal(payments.sales[1].amount, '45.25');
	assert.equal((await object(await expect('DELETE', '/promos/' + flat.id, 200, undefined, writer))).status, 'disabled');
	await expect('POST', '/orders', 400, { ...purchase, promoId: flat.id });
	assert.equal(payments.sales.length, 2);
});

test('comp promo issues a usable link, guests and ledger atomically and cancels without the processor', async () => {
	const discount = await post('/promos', { ...promo, price: 0 }, writer);
	await expect('GET', '/promos/' + discount.id, 410);
	const [order] = await list('/orders');
	assert.equal(order.amount, 0);
	assert.equal((await list('/guests?createdReason=comp')).length, 2);
	const html = String(mail.messages[0].get('html'));
	const link = html.match(/my-tickets\?t=([^"]+)/)?.[1];
	assert(link);
	const page = await get('/mytickets?t=' + link);
	assert(Array.isArray(page.tickets) && page.tickets.length === 2);
	await expect('DELETE', '/orders/' + order.id, 204, undefined, admin);
	await expect('GET', '/mytickets?t=' + link, 204);
	assert.equal(payments.sales.length + payments.reversals.length, 0);
	assert.deepEqual(await list('/transactions'), []);
});

test('a failing guest write cannot leave half a comp or charge a buyer', async () => {
	await sql`ALTER TABLE guests ADD CONSTRAINT test_failure CHECK (false)`;
	try {
		await expect('POST', '/promos', 500, { ...promo, price: 0 }, writer);
		await expect('POST', '/orders', 500, purchase);
		for (const path of ['/promos', '/orders', '/guests', '/customers', '/transactions']) assert.deepEqual(await list(path), []);
		assert.equal(mail.messages.length + payments.sales.length, 0);
	} finally {
		await sql`ALTER TABLE guests DROP CONSTRAINT test_failure`;
	}
});

test('a charged sale still succeeds when processor metadata and email fail', async () => {
	mail.fail = true;
	await sql`ALTER TABLE transactions ADD CONSTRAINT test_failure CHECK (processor_transaction_id IS NULL)`;
	try {
		const order = await buy();
		assert.equal((await list('/orders')).length, 1);
		assert.equal((await list(`/orders/${order.id}/tickets`)).length, 1);
		assert.equal((await list('/transactions'))[0].processorTransactionId, null);
		assert.equal(mail.messages.length, 1);
		assert.equal(payments.sales.length, 1);
	} finally {
		await sql`ALTER TABLE transactions DROP CONSTRAINT test_failure`;
	}
});

for (const [status, type] of [
	['settled', 'refund'],
	['settling', 'refund'],
	['submitted_for_settlement', 'void']
]) {
	test(`${status} sale uses ${type} once across retries, archives guests and links both transactions`, async () => {
		payments.status = status;
		const order = await buy();
		const path = '/orders/' + order.id;
		payments.failReversal = true;
		await expect('DELETE', path, 500, undefined, admin);
		assert.equal((await get(path, reader)).status, 'complete');
		assert.equal((await list(path + '/tickets'))[0].status, 'active');
		payments.failReversal = false;
		payments.reversals.length = 0;
		const cancel = () => request('DELETE', path, undefined, admin);
		assert.deepEqual((await Promise.all([cancel(), cancel()])).map(r => r.status).sort(), [204, 409]);
		assert.deepEqual(payments.reversals, [type + ':sale-1']);
		assert.equal((await get(path, reader)).status, 'canceled');
		assert.equal((await list(path + '/tickets'))[0].status, 'archived');
		const ledger = await list(path + '/transactions');
		assert.equal(ledger.length, 2);
		assert.equal(ledger.find(row => row.type === type)?.parentTransactionId, ledger.find(row => row.type === 'sale')?.id);
		await expect('GET', '/mytickets?t=' + order.token, 204);
	});
}

test('scanner conflict bodies preserve pre-check-in semantics for early, inactive and retired tickets', async () => {
	const { id } = await buy();
	const [ticket] = await list(`/orders/${id}/tickets`);
	const scan = { ticketToken: ticket.qrPayload };
	for (const path of ['/inspect', '/check-ins']) {
		await expect('POST', path, 400, { ticketToken: 123 }, door);
		await expect('POST', path, 404, { ticketToken: 'missing' }, door);
	}
	await patch('/events/' + event, { date: new Date(Date.now() + 7200000).toISOString() });
	for (const status of [412, 410, 423]) {
		if (status === 410) await patch('/events/' + event, { status: 'archived' });
		if (status === 423) await expect('DELETE', '/guests/' + ticket.id, 200, undefined, writer);
		const body = await object(await expect('POST', '/check-ins', status, scan, door));
		assert.equal(body.id, ticket.id);
		assert.equal(body.eventId, event);
		assert.equal(body.checkInTime, null);
		assert(!('ticketSeed' in body));
	}
});

test('customer transfer authorizes all orders, rolls back mixed selections and rotates every QR', async () => {
	const first = await buy(),
		second = await buy();
	const a = (await list('/orders/' + first.id + '/tickets'))[0],
		b = (await list('/orders/' + second.id + '/tickets'))[0];
	const selection = [
		{ id: a.id, orderId: first.id },
		{ id: b.id, orderId: second.id }
	];
	const transfer = { orderToken: first.token, tickets: selection, transferee: contact };
	const path = '/mytickets/transfers';
	await expect('GET', '/mytickets', 400);
	await expect('GET', '/mytickets?t=invalid', 401);
	await expect('POST', path, 401, { ...transfer, orderToken: 'bad' });
	await expect('POST', path, 400, { ...transfer, transferee: { ...contact, email: 'invalid,invalid' } });
	await expect('POST', path, 403, { ...transfer, tickets: [{ ...selection[0], orderId: unknown }] });
	await expect('POST', path, 404, { ...transfer, tickets: [selection[0], { ...selection[1], id: unknown }] });
	assert.deepEqual(await list('/orders/' + first.id + '/transfers'), []);
	assert.equal((await get('/guests/' + a.id, reader)).status, 'active');
	await expect('POST', path, 201, transfer);
	await expect('POST', path, 409, transfer);
	assert.equal(mail.messages.length, 3);
	assert.match(String(mail.messages[2].get('html')), /my-tickets\?t=/);
	for (const [i, source] of [first, second].entries()) {
		const [child] = await list('/orders/' + source.id + '/transfers');
		assert.equal(child.parentOrderId, source.id);
		assert.equal(child.amount, 0);
		const [replacement] = await list('/orders/' + child.id + '/tickets');
		assert.notEqual(replacement.qrPayload, [a, b][i].qrPayload);
		assert.equal((await get('/orders/' + source.id, reader)).status, 'transferred');
		await expect('POST', '/check-ins', 423, { ticketToken: [a, b][i].qrPayload }, door);
		await expect('DELETE', '/orders/' + source.id, 409, undefined, admin);
	}
	assert.equal((await list('/transactions')).length, 2);
});

test('staff and buyer transfer conflict, ownership and used ticket checks', async () => {
	const first = await buy({ cart: [{ productId: product, quantity: 2 }] });
	const [ticket, other] = await list('/orders/' + first.id + '/tickets');
	const path = '/orders/' + first.id + '/transfers';
	const transfer = { transferee: contact, guestIds: [ticket.id, ticket.id] };
	await expect('POST', path, 400, { ...transfer, guestIds: [] }, writer);
	await expect('POST', '/check-ins', 200, { ticketToken: other.qrPayload }, door);
	await expect('POST', path, 409, { ...transfer, guestIds: [other.id] }, writer);
	const send = () => request('POST', path, transfer, writer);
	const results = await Promise.all([send(), send()]);
	assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
	const [child] = await list(path);
	assert(results.some(r => r.headers.get('location')?.endsWith(path + '/' + child.id)));
	assert.equal((await list('/orders/' + child.id + '/tickets')).length, 1);
});

const atMinutes = (minutes: number) => new Date(Date.now() + minutes * 60000).toISOString();
test('concurrent schedulers advance tiers at cutoff while existing carts retain five minutes of grace', async () => {
	await patch('/products/' + product, { availableUntil: atMinutes(-1), nextTierProductId: next });
	const settings = await get('/event-settings/' + event);
	assert(Array.isArray(settings.products));
	const current = settings.products.find(row => row.id === product);
	assert.equal(current.status, 'archived');
	assert.equal(current.meta.nextTierProductId, next);
	await Promise.all([syncProductAvailability(), syncProductAvailability()]);
	assert.equal((await get('/products/' + next, reader)).status, 'active');
	assert.equal((await get('/products/' + product, reader)).status, 'active');
	const { meta } = await get('/event-settings/' + event);
	assert(isRecordLike(meta) && meta.currentTicket === next);
	await buy();
	await patch('/products/' + product, { availableUntil: atMinutes(-6) });
	await expect('POST', '/orders', 410, purchase);
	await syncProductAvailability();
	assert.equal((await get('/products/' + product, reader)).status, 'archived');
	assert.equal(payments.sales.length, 1);
});

test('scheduled starts, elapsed windows, legacy metadata, self-reference and cross-event rollover', async () => {
	await patch('/products/' + product, { availableFrom: atMinutes(30) });
	await expect('POST', '/orders', 410, purchase);
	await patch('/products/' + product, { availableFrom: null, status: 'inactive', meta: { saleStartsAt: atMinutes(-1) } });
	await syncProductAvailability();
	assert.equal((await get('/products/' + product, reader)).status, 'active');
	await patch('/products/' + next, { availableFrom: atMinutes(-30), availableUntil: atMinutes(-1) });
	await syncProductAvailability();
	assert.equal((await get('/products/' + next, reader)).status, 'archived');
	await sql`INSERT INTO events(id,date,status) VALUES(${unknown},now(),'active')`;
	await sql`UPDATE products SET event_id=${unknown},status='inactive',available_from=null,available_until=null WHERE id=${next}`;
	await patch('/products/' + product, { meta: { saleEndsAt: atMinutes(-10), nextTierProductId: next } });
	await syncProductAvailability();
	assert.equal((await get('/products/' + next, reader)).status, 'inactive');
	await expect('POST', '/orders', 410, purchase);
});

test('mixed carts honor bundle admission and accommodation visibility without duplicate tickets', async () => {
	const basic = { price: 0, description: 'Included', name: 'Bundle', admissionTier: 'vip', eventId: event };
	const bundle = await post('/products', { ...basic, type: 'bundle-ticket', targetProductId: product }, admin);
	const room = await post('/products', { ...basic, type: 'accomodation', name: 'Room', price: 25 }, admin);
	for (const { id } of [bundle, room]) await patch('/products/' + id, { status: 'active' });
	await expect('POST', '/orders', 410, { ...purchase, cart: [{ productId: bundle.id, quantity: 1 }] });
	const order = await buy({ cart: [...purchase.cart, { productId: room.id, quantity: 1 }] });
	const details = await get('/orders/' + order.id, reader);
	assert.equal(details.amount, 75.25);
	assert(Array.isArray(details.items) && details.items.length === 3);
	const page = await get('/mytickets?t=' + order.token);
	assert(Array.isArray(page.tickets) && page.tickets.length === 2);
	assert.deepEqual(page.tickets.map(row => row.admissionTier).sort(), ['general', 'vip']);
	assert(Array.isArray(page.accommodations) && page.accommodations[0].productName === 'Room');
});

test('upgrade is limited to one active ticket and leaves the buyer link and QR intact', async () => {
	const order = await buy();
	const [ticket] = await list('/orders/' + order.id + '/tickets');
	const upgrade = await post('/products', { price: 15, description: 'VIP upgrade', name: 'VIP', type: 'upgrade', targetProductId: product, admissionTier: 'vip' }, admin);
	await patch('/products/' + upgrade.id, { status: 'active' });
	const body = { ...purchase, cart: [{ productId: upgrade.id, quantity: 1 }] };
	await expect('POST', '/orders', 400, body);
	const valid = { ...body, targetGuestId: ticket.id };
	const response = await post('/orders', valid);
	assert(!('token' in response));
	await expect('POST', '/orders', 400, valid);
	const page = await get('/mytickets?t=' + order.token);
	assert(Array.isArray(page.tickets) && page.tickets.length === 1);
	assert.equal(page.tickets[0].qrPayload, ticket.qrPayload);
	assert.equal(page.tickets[0].admissionTier, 'vip');
	assert.equal(payments.sales.length, 2);
	assert.match(String(mail.messages[1].get('subject')), /Upgrade/);
});

test('a link never grants access to a different customer, even when mixed with valid tickets', async () => {
	const first = await buy();
	const [ticket] = await list('/orders/' + first.id + '/tickets');
	const [other] = await sql<{ id: string }[]>`INSERT INTO customers(id,email,first_name,last_name) VALUES(${unknown},'fixture@example.invalid','Other','Buyer') RETURNING id`;
	await sql`INSERT INTO orders(id,customer_id,status,amount) VALUES(${unknown},${other.id},'complete',0)`;
	await sql`
		INSERT INTO guests(id, event_id, first_name, last_name, admission_tier, order_id, created_reason, ticket_seed)
		VALUES(${unknown}, ${event}, 'Other', 'Buyer', 'general', ${unknown}, 'comp', 'fixture-seed')
	`;
	const page = await get('/mytickets?t=' + first.token);
	assert(Array.isArray(page.tickets) && page.tickets.length === 1);
	await expect('POST', '/mytickets/transfers', 403, {
		orderToken: first.token,
		transferee: contact,
		tickets: [
			{ orderId: first.id, id: ticket.id },
			{ orderId: unknown, id: unknown }
		]
	});
	assert.equal((await get('/guests/' + ticket.id, reader)).status, 'active');
	assert.equal(mail.messages.length, 1);
});

test('parallel new-customer purchases converge and active single-use promos serialize even without a cap', async () => {
	await Promise.all([buy(), buy()]);
	assert.equal((await list('/customers')).length, 1);
	const discount = await post('/promos', promo, writer);
	const send = () => request('POST', '/orders', { ...purchase, promoId: discount.id });
	const attempts = await Promise.all([send(), send()]);
	assert.deepEqual(attempts.map(r => r.status).sort(), [201, 400]);
	assert.equal(payments.sales.length, 3);
});

test('a new link includes earlier tickets when email fails and receipt names are escaped', async () => {
	await buy({ customer: { ...contact, firstName: '<Joe>' } });
	const html = String(mail.messages[0].get('html'));
	assert(html.includes('&lt;Joe&gt;') && !html.includes('<Joe>'));
	mail.fail = true;
	const fresh = await buy();
	const page = await get('/mytickets?t=' + fresh.token);
	assert(Array.isArray(page.tickets) && page.tickets.length === 2);
});

test('foreign keys, missing detail subresources, and aggregate lookups return deliberate client errors', async () => {
	await expect('POST', '/guests', 400, { ...contact, eventId: unknown, admissionTier: 'vip' }, writer);
	await expect('POST', '/promos', 400, { ...promo, productId: unknown }, writer);
	for (const path of [`/orders/${unknown}/token`, `/transactions/${unknown}/processor-details`, `/events/${unknown}/summary`, `/events/${unknown}/extended-stats`]) {
		await expect('GET', path, 404, undefined, reader);
	}
	await expect('DELETE', '/orders/' + unknown, 404, undefined, admin);
});

test('a refund ledger failure before the processor leaves an active ticket and no reversal', async () => {
	const { id } = await buy();
	await sql`ALTER TABLE transactions ADD CONSTRAINT test_failure CHECK (type='sale')`;
	try {
		await expect('DELETE', '/orders/' + id, 500, undefined, admin);
		assert.equal(payments.reversals.length, 0);
		assert.equal((await get('/orders/' + id, reader)).status, 'complete');
		assert.equal((await list('/orders/' + id + '/tickets'))[0].status, 'active');
	} finally {
		await sql`ALTER TABLE transactions DROP CONSTRAINT test_failure`;
	}
});

test('metadata failure after a refund preserves cancellation and prevents another refund', async () => {
	const { id } = await buy();
	await sql`ALTER TABLE transactions ADD CONSTRAINT test_failure CHECK (type='sale' OR processor_transaction_id IS NULL)`;
	try {
		await expect('DELETE', '/orders/' + id, 204, undefined, admin);
		await expect('DELETE', '/orders/' + id, 409, undefined, admin);
		assert.equal(payments.reversals.length, 1);
		const [ticket] = await list('/orders/' + id + '/tickets');
		assert.equal(ticket.status, 'archived');
		await expect('PATCH', '/guests/' + ticket.id, 400, { status: 'active' }, writer);
	} finally {
		await sql`ALTER TABLE transactions DROP CONSTRAINT test_failure`;
	}
});

test('VIP purchases keep their minimum admission after transfer. The source seed cannot be reactivated', async () => {
	await sql`UPDATE products SET admission_tier='vip' WHERE id=${product}`;
	const { id } = await buy();
	const [original] = await list('/orders/' + id + '/tickets');
	await expect('PATCH', '/guests/' + original.id, 400, { admissionTier: 'general' }, writer);
	const path = `/orders/${id}/transfers`;
	await expect('POST', path, 201, { guestIds: [original.id], transferee: contact }, writer);
	const [child] = await list(path);
	const [replacement] = await list('/orders/' + child.id + '/tickets');
	await expect('PATCH', '/guests/' + replacement.id, 400, { admissionTier: 'general' }, writer);
	await expect('PATCH', '/guests/' + original.id, 400, { status: 'active' }, writer);
});

test('concurrent refund and transfer cannot both succeed or leave a new ticket on a canceled order', async () => {
	const { id } = await buy();
	const path = '/orders/' + id;
	const [ticket] = await list(path + '/tickets');
	const [refund, transfer] = await Promise.all([request('DELETE', path, undefined, admin), request('POST', path + '/transfers', { guestIds: [ticket.id], transferee: contact }, writer)]);
	const children = await list(path + '/transfers');
	if (refund.status === 204) {
		assert.equal(transfer.status, 403);
		assert.equal(children.length, 0);
		assert.equal(payments.reversals.length, 1);
	} else {
		assert.equal(refund.status, 409);
		assert.equal(transfer.status, 201);
		assert.equal(children.length, 1);
		assert.equal(payments.reversals.length, 0);
	}
});

test('an expired promo and an invalid target cannot consume a payment', async () => {
	const id = field(await post('/promos', promo, writer), 'id');
	await sql`UPDATE promos SET expiration=now()-interval '1 hour' WHERE id=${id}`;
	await expect('POST', '/orders', 400, { ...purchase, promoId: id });
	await expect('POST', '/orders', 400, { ...purchase, targetGuestId: unknown });
	assert.equal(payments.sales.length, 0);
});
