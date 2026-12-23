import braintree from 'braintree';
import { braintree as btConfig } from '../config.js';
export const gateway = new braintree.BraintreeGateway({
	environment: braintree.Environment[btConfig.environment as keyof typeof braintree.Environment],
	merchantId: btConfig.merchantId!,
	publicKey: btConfig.publicKey!,
	privateKey: btConfig.privateKey!
});
