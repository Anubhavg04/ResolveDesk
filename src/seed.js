import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { db } from './db.js';
import { hashPassword, validPassword } from './auth.js';

const email = typeof process.env.ADMIN_EMAIL === 'string'
  ? process.env.ADMIN_EMAIL.trim().toLowerCase()
  : '';
const password = process.env.ADMIN_PASSWORD;
const organizationName = process.argv[2] || process.env.ORG_NAME || 'Demo';
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)
  throw new Error('Set ADMIN_EMAIL to a valid email address in .env');
if (!validPassword(password))
  throw new Error('Set ADMIN_PASSWORD to a password at least 12 characters long in .env');
if (typeof organizationName !== 'string' || !organizationName.trim() || organizationName.length > 200)
  throw new Error('Organization name must be 1-200 characters');

try {
  await db.query(readFileSync('schema.sql', 'utf8'));
  const client = await db.connect();
  let publicCode;
  try {
    await client.query('begin');
    let { rows: [org] } = await client.query(
      'select id,public_slug from orgs where name=$1 order by id limit 1 for update',
      [organizationName.trim()]);
    if (!org) {
      publicCode = randomBytes(16).toString('hex');
      ({ rows: [org] } = await client.query(
        'insert into orgs(name,key_hash,public_slug) values($1,null,$2) returning id,public_slug',
        [organizationName.trim(), publicCode]));
    } else {
      publicCode = org.public_slug || randomBytes(16).toString('hex');
      if (!org.public_slug) {
        await client.query('update orgs set public_slug=$1 where id=$2', [publicCode, org.id]);
      }
    }

    const { rows: [existing] } = await client.query(
      'select id,role from users where org_id=$1 and email=$2',
      [org.id, email]);
    if (existing && existing.role !== 'admin')
      throw new Error('ADMIN_EMAIL already belongs to a non-admin user in this organization');
    if (!existing) {
      await client.query(
        'insert into users(org_id,email,password_hash,role) values($1,$2,$3,\'admin\')',
        [org.id, email, await hashPassword(password)]);
    }
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
  const baseUrl = (process.env.PUBLIC_BASE_URL || `http://localhost:${process.env.PORT || 3000}`)
    .replace(/\/+$/, '');
  console.log(`Admin account ready: ${email}`);
  console.log(`Organization code: ${publicCode}`);
  console.log(`Public support form: ${baseUrl}/support/${publicCode}`);
} finally {
  await db.end();
}
