import pg from 'pg';
import { createHash } from 'node:crypto';
export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
export const hash = key => createHash('sha256').update(key).digest('hex');
