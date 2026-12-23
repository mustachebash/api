import { mock } from 'node:test';
import { OAuth2Client } from 'google-auth-library';
import { gateway } from '../lib/utils/payments.js';

export const contact = { firstName: 'Joe', lastName: 'Fixture', email: 'joe@mustachebash.com' };
export const payments = {
	sales: [] as { amount: string; paymentMethodNonce: string; deviceData?: string }[],
	reversals: [] as string[],
	status: 'settled',
	decline: false,
	failFind: false,
	failReversal: false
};
export const mail = { messages: [] as FormData[], subscriptions: [] as string[], fail: false };
export const http = globalThis.fetch;

export function resetProviders() {
	payments.sales.length = payments.reversals.length = mail.messages.length = mail.subscriptions.length = 0;
	payments.status = 'settled';
	payments.decline = payments.failFind = payments.failReversal = mail.fail = false;
}

export function installProviders() {
	// Use real domain services. Replace only I/O boundaries and fail closed on unexpected calls.
	mock.method(OAuth2Client.prototype, 'verifyIdToken', async ({ idToken, audience }: { idToken: string; audience: string }) => {
		if (idToken === 'bad' || audience !== 'test-client') throw new Error('Invalid test identity');
		return { getPayload: () => ({ name: 'Fixture', email: contact.email, hd: idToken === 'external' ? 'example.invalid' : 'mustachebash.com' }), getUserId: () => idToken };
	});
	mock.method(gateway.transaction, 'sale', async (input: (typeof payments.sales)[number]) => {
		payments.sales.push(input);
		if (input.paymentMethodNonce === 'exception') throw new Error('Processor offline');
		return { success: !payments.decline, transaction: { amount: input.amount, id: `sale-${payments.sales.length}`, createdAt: new Date().toISOString() } };
	});
	mock.method(gateway.transaction, 'find', async (id: string) => {
		if (payments.failFind) throw new Error('Processor offline');
		return { id, status: payments.status };
	});
	for (const method of ['refund', 'void'] as const) {
		mock.method(gateway.transaction, method, async (id: string) => {
			payments.reversals.push(`${method}:${id}`);
			return { success: !payments.failReversal, transaction: { amount: payments.sales[0].amount, id: `${method}-${id}`, createdAt: new Date().toISOString() } };
		});
	}
	mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
		if (url === 'https://api.mailgun.net/v3/example.invalid/messages' && init.body instanceof FormData) mail.messages.push(init.body);
		else if (url.startsWith('https://us1.api.mailchimp.com/3.0/lists/') && typeof init.body === 'string') mail.subscriptions.push(init.body);
		else throw new Error('Unexpected provider request');
		return new Response(null, { status: mail.fail ? 503 : 204 });
	});
}
