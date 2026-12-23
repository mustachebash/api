/**
 * Database Utility
 *
 * @exports a singleton that exposes an encapsulated sql function
 */
import postgres from 'postgres';
import { postgres as pgConfig } from '../config.js';

export type Metadata = Record<string, postgres.JSONValue>;

export const sql = postgres({
	host: pgConfig.host,
	port: pgConfig.port ? Number(pgConfig.port) : 5432,
	username: pgConfig.username,
	password: pgConfig.password,
	database: pgConfig.database,
	ssl: 'prefer',
	transform: postgres.camel
});

// Routes can coordinate a multi-domain write without issuing SQL.
export const withTransaction = sql.begin;
