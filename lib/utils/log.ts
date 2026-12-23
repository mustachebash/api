/**
 * Logger
 *
 * Class for creating a Pino logger
 */
import { pino } from 'pino';
import { runtime } from '../config.js';

import type { AppContext } from '../app.js';

export type { Logger } from 'pino';

function levelToSeverity(level: number) {
	switch (level) {
		case pino.levels.values.trace:
		case pino.levels.values.debug:
			return 'DEBUG';

		case pino.levels.values.info:
			return 'INFO';

		case pino.levels.values.warn:
			return 'WARNING';

		case pino.levels.values.error:
			return 'ERROR';

		case pino.levels.values.fatal:
			return 'CRITICAL';

		default:
			return 'DEFAULT';
	}
}

function stackdriverFormatter(
	obj: object & {
		ctx?: AppContext;
		request?: AppContext['request'];
		response?: AppContext['response'];
		httpRequest?: Record<string, unknown>;
	}
) {
	const { request, response, ctx } = obj;
	if (request) {
		obj.httpRequest = {
			requestMethod: request.method,
			requestUrl: request.path,
			remoteIp: request.ip,
			status: response?.status,
			userAgent: request.headers['user-agent'],
			...(ctx?.state.responseTime && {
				// responseTime is in milliseconds
				latency: `${ctx.state.responseTime / 1000}s`
			}),
			responseSize: response?.length
		};
	}

	return obj;
}

function requestSerializer(request: AppContext['request']) {
	if (!request) return request;

	return { method: request.method, url: request.path, remoteAddress: request.ip };
}

function ctxSerializer(ctx: AppContext) {
	if (!ctx) return ctx;

	const ctxObj: Record<string, unknown> = {};

	if (ctx._matchedRoute) ctxObj.route = ctx._matchedRoute;
	if (ctx.state.responseTime) ctxObj.responseTime = ctx.state.responseTime;

	return ctxObj;
}

function responseSerializer(response: AppContext['response']) {
	if (!response) return response;

	const resObj = {
		headers: response.headers,
		status: response.status,
		length: response.length
	};

	return resObj;
}

// Third-party exceptions can include credentials, request bodies and URLs.
function errSerializer(err: Error & { code?: string }) {
	return {
		name: err.name,
		code: err.code,
		stack: err.stack
			?.split('\n')
			.filter(line => line.startsWith('    at '))
			.join('\n')
	};
}

const NODE_ENV = runtime.environment,
	logLevel = runtime.logLevel || (NODE_ENV !== 'production' ? 'debug' : 'info'),
	logger = pino({
		name: 'Mustache Bash API Logger',
		level: logLevel,
		// This is for StackDriver
		messageKey: 'message',
		...(NODE_ENV === 'production' && {
			formatters: {
				log: stackdriverFormatter,
				level: (_label, number) => ({ severity: levelToSeverity(number) })
			}
		}),
		...(NODE_ENV !== 'production' &&
			NODE_ENV !== 'test' && {
				transport: {
					target: './log-prettifier.js'
				}
			}),
		serializers: {
			request: requestSerializer,
			response: responseSerializer,
			ctx: ctxSerializer,
			err: errSerializer
		}
	});

export default logger;
