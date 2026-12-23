import { ServiceError } from './service-error.js';
export function isRecordLike(body: unknown): body is Record<string, unknown> {
	return typeof body === 'object' && body !== null && !Array.isArray(body);
}

export function isServiceError(e: unknown): e is ServiceError {
	return e instanceof ServiceError;
}

export function isUuid(value: unknown): value is string {
	return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}
