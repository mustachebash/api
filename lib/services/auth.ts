/**
 * Auth service
 * Handles user authentication and authorization, as well as user management
 */
import { ServiceError } from '../utils/service-error.js';
import jwt from 'jsonwebtoken';
import { randomUUID as uuidV4 } from 'node:crypto';
import { OAuth2Client, TokenPayload } from 'google-auth-library';
import { isUuid } from '../utils/type-guards.js';
import { sql } from '../utils/db.js';
import * as config from '../config.js';

const googleAuthClient = new OAuth2Client();

export type User = {
	id: string;
	username: string;
	displayName: string;
	role: string;
	status: 'active' | 'archived';
	created: Date;
	updated: Date;
};

class AuthServiceError extends ServiceError {}

type Principal = Pick<User, 'id' | 'role' | 'displayName'>;
const roles = ['root', 'god', 'admin', 'write', 'read', 'doorman'];
type AccessToken = {
	sub: string;
	role: string;
};
function generateAccessToken(user: Principal) {
	return jwt.sign(
		{
			exp: Math.floor(Date.now() / 1000) + 60 * 20, // In seconds, 20m expiration
			iss: 'mustachebash',
			sub: user.id,
			role: user.role,
			name: user.displayName
		},
		config.jwt.secret
	);
}

export function validateAccessToken(accessToken: string): AccessToken {
	const tokenPayload = jwt.verify(accessToken, config.jwt.secret, { issuer: 'mustachebash' });

	if (typeof tokenPayload !== 'object' || !isUuid(tokenPayload.sub) || typeof tokenPayload.role !== 'string' || !roles.includes(tokenPayload.role))
		throw new AuthServiceError('Invalid token', 'UNAUTHORIZED');

	return { sub: tokenPayload.sub, role: tokenPayload.role };
}

type RefreshToken = {
	jti: string;
	sub: string;
};
function generateRefreshToken(user: Principal, jti: string) {
	return jwt.sign(
		{
			exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30, // In seconds, 30d expiration
			iss: 'mustachebash',
			aud: 'mustachebash-refresh',
			sub: user.id,
			jti
		},
		config.jwt.secret
	);
}

function validateRefreshToken(refreshToken: string): RefreshToken {
	const tokenPayload = jwt.verify(refreshToken, config.jwt.secret, { issuer: 'mustachebash', audience: 'mustachebash-refresh' });

	if (typeof tokenPayload !== 'object' || !isUuid(tokenPayload.sub) || !isUuid(tokenPayload.jti)) throw new AuthServiceError('Invalid token', 'UNAUTHORIZED');

	return { sub: tokenPayload.sub, jti: tokenPayload.jti };
}

export async function authenticateGoogleUser(token: string, { userAgent, ip }: { userAgent: string; ip: string }): Promise<{ accessToken: string; refreshToken: string }> {
	if (!token) throw new AuthServiceError('Missing token', 'UNAUTHORIZED');

	let payload: TokenPayload | undefined, googleUserId: string | null;
	try {
		const ticket = await googleAuthClient.verifyIdToken({
			idToken: token,
			audience: config.google.identityClientId
		});

		payload = ticket.getPayload();
		googleUserId = ticket.getUserId();
	} catch (e) {
		throw new AuthServiceError('Failed to verify Google token', 'UNAUTHORIZED', e);
	}

	if (!payload || !googleUserId) throw new AuthServiceError('Invalid token', 'UNAUTHORIZED');

	// Only org users are allowed
	if (payload['hd'] !== 'mustachebash.com') throw new AuthServiceError('Invalid email domain', 'UNAUTHORIZED');
	if (['115750122407052152212'].includes(googleUserId)) throw new AuthServiceError('Disallowed user', 'UNAUTHORIZED');

	const { email, name } = payload;
	try {
		return await sql.begin(async tx => {
			let [user] = await tx<(Principal & { subClaim: string | null; status: User['status'] })[]>`
				SELECT id, display_name, role, sub_claim, status FROM users
				WHERE sub_claim = ${googleUserId} OR (sub_claim IS NULL AND username = ${email ?? ''}) FOR UPDATE
			`;
			if (!user) {
				if (!email || !name) throw new AuthServiceError('Missing user data', 'UNAUTHORIZED');
				[user] = await tx<(Principal & { subClaim: string | null; status: User['status'] })[]>`
					INSERT INTO users(id, username, display_name, role, sub_claim, authority)
					VALUES (${uuidV4()}, ${email}, ${name}, 'read', ${googleUserId}, 'google')
					ON CONFLICT(sub_claim) DO UPDATE SET sub_claim = excluded.sub_claim RETURNING id, display_name, role, sub_claim, status
				`;
			}
			if (user.status !== 'active') throw new AuthServiceError('Inactive user', 'UNAUTHORIZED');
			if (user.subClaim === null) await tx`UPDATE users SET sub_claim=${googleUserId},updated=now() WHERE id=${user.id}`;
			const jti = uuidV4();
			await tx`INSERT INTO refresh_tokens(id,user_id,user_agent,ip) VALUES (${jti},${user.id},${userAgent},${ip})`;
			return { accessToken: generateAccessToken(user), refreshToken: generateRefreshToken(user, jti) };
		});
	} catch (e) {
		if (e instanceof AuthServiceError) throw e;
		throw new AuthServiceError('Could not sign in', 'DB_ERROR', e);
	}
}

export async function refreshAccessToken(refreshToken: string, { userAgent, ip }: { userAgent: string; ip: string }): Promise<string> {
	let claims: RefreshToken;
	try {
		claims = validateRefreshToken(refreshToken);
	} catch (e) {
		throw new AuthServiceError('Invalid refresh token', 'UNAUTHORIZED', e);
	}
	try {
		const [user] = await sql<Principal[]>`
			UPDATE refresh_tokens r SET user_agent = ${userAgent}, ip = ${ip}, last_accessed = now()
			FROM users u WHERE r.id = ${claims.jti} AND r.user_id = ${claims.sub} AND u.id = r.user_id AND u.status = 'active'
			RETURNING u.id, u.display_name, u.role
		`;
		if (!user) throw new AuthServiceError('Invalid refresh token', 'UNAUTHORIZED');
		return generateAccessToken(user);
	} catch (e) {
		if (e instanceof AuthServiceError) throw e;
		throw new AuthServiceError('Could not refresh user', 'DB_ERROR', e);
	}
}

export function checkScope(userRole: string, scopeRequired: string): boolean {
	const level = roles.indexOf(userRole);
	return level >= 0 && level <= roles.indexOf(scopeRequired);
}

export async function getUsers(): Promise<User[]> {
	let users;
	try {
		users = await sql<User[]>`
			SELECT id, username, display_name, role, status, created, updated
			FROM users
		`;
	} catch (e) {
		throw new AuthServiceError('Failed to query for users', 'DB_ERROR', e);
	}

	return users;
}

export async function getUser(id: string): Promise<User> {
	let user;
	try {
		[user] = await sql<User[]>`
			SELECT id, username, display_name, role, status, created, updated
			FROM users
			WHERE id = ${id}
		`;
	} catch (e) {
		throw new AuthServiceError('Failed to query for user', 'DB_ERROR', e);
	}

	if (!user) throw new AuthServiceError('User does not exist', 'NOT_FOUND');

	return user;
}
