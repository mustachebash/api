import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, beforeEach } from 'node:test';
import jwt from 'jsonwebtoken';
import { app } from '../lib/app.js';
import { postgres, runtime, jwt as secrets, braintree } from '../lib/config.js';
import { sql } from '../lib/utils/db.js';
import { isRecordLike } from '../lib/utils/type-guards.js';
import { contact, http, installProviders, resetProviders } from './providers.js';

assert.equal(runtime.environment, 'test');
assert.equal(postgres.host, '127.0.0.1');
assert.equal(postgres.database, 'api_test');
assert.equal(braintree.environment, 'Sandbox');

export const event = '10000000-0000-4000-8000-000000000001',
	product = '20000000-0000-4000-8000-000000000001',
	next = '20000000-0000-4000-8000-000000000002',
	staff = '30000000-0000-4000-8000-000000000001',
	unknown = '40000000-0000-4000-8000-000000000001';
export const authorization = (role = 'admin') => `Bearer ${jwt.sign({ iss: 'mustachebash', sub: staff, role }, secrets.secret, { expiresIn: '20m' })}`;
export const admin = authorization(),
	writer = authorization('write'),
	reader = authorization('read'),
	door = authorization('doorman');
export const purchase = { paymentMethodNonce: 'fixture-nonce', deviceData: 'fixture-device', cart: [{ productId: product, quantity: 1 }], customer: contact };
export const promo = { type: 'single-use', productId: product, price: 35, productQuantity: 2, recipientName: 'Joe Fixture', recipientEmail: contact.email };

let origin: string;
const server = app.listen(0, '127.0.0.1');
before(async () => {
	installProviders();
	if (!server.listening) await once(server, 'listening');
	const address = server.address();
	assert(address && typeof address !== 'string');
	origin = `http://127.0.0.1:${address.port}`;
});
after(async () => {
	server.close();
	await sql.end();
});
beforeEach(async () => {
	resetProviders();
	await sql`TRUNCATE users, refresh_tokens, events, customers, products, promos, orders, order_items, transactions, guests`;
	await sql`INSERT INTO users(id,username,display_name,role,authority,sub_claim) VALUES(${staff},'staff@example.invalid','Staff','admin','google','staff')`;
	await sql`INSERT INTO events(id,date,name,sales_enabled,status,meta) VALUES(${event},now(),'Bash',true,'active',${sql.json({ currentTicket: product })})`;
	await sql`
		INSERT INTO products(id, type, name, description, price, event_id, status, admission_tier, promo) VALUES
		(${product}, 'ticket', 'Early', 'Entry', 50.25, ${event}, 'active', 'general', false),
		(${next}, 'ticket', 'Late', 'Entry', 75, ${event}, 'inactive', 'general', false)
	`;
});

export async function request(method: string, path: string, body?: unknown, auth?: string, headers: Record<string, string> = {}) {
	return http(origin + '/v1' + path, {
		method,
		headers: { ...(auth && { authorization: auth }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
		body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
		signal: AbortSignal.timeout(15000)
	});
}
export async function expect(method: string, path: string, status: number, body?: unknown, auth?: string) {
	const response = await request(method, path, body, auth);
	assert.equal(response.status, status, `${method} ${path.split('?')[0]} expected ${status}, got ${response.status}`);
	assert.equal(response.headers.get('api-version'), runtime.version);
	if (status === 204) assert.equal(await response.text(), '');
	return response;
}
export async function object(response: Response) {
	const data: unknown = await response.json();
	assert(isRecordLike(data));
	return data;
}
export async function list(path: string, auth = reader) {
	const data: unknown = await (await expect('GET', path, 200, undefined, auth)).json();
	assert(Array.isArray(data) && data.every(isRecordLike));
	return data;
}
export function field(data: Record<string, unknown>, key: string) {
	const value = data[key];
	assert(typeof value === 'string');
	return value;
}
export async function post(path: string, body: unknown, auth?: string) {
	const response = await expect('POST', path, 201, body, auth);
	const data = await object(response);
	if (!path.startsWith('/mytickets/')) assert(response.headers.get('location')?.endsWith(`/v1${path}/${data.id ?? data.orderId}`));
	return data;
}
export async function buy(extras: Record<string, unknown> = {}) {
	const order = await post('/orders', { ...purchase, ...extras });
	return { id: field(order, 'orderId'), token: field(order, 'token'), confirmation: field(order, 'confirmationId') };
}
export const get = async (path: string, auth?: string) => object(await expect('GET', path, 200, undefined, auth));
export const patch = async (path: string, body: unknown, auth = admin) => object(await expect('PATCH', path, 200, body, auth));
