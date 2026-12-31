import { randomBytes } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { PDFParse } from 'pdf-parse';
import { db } from './db.js';
import { embed } from './embeddings.js';
import { configuredCostRates } from './core.js';
import {
  hashPassword, hashSessionToken, newSessionToken, validPassword, verifyPassword
} from './auth.js';

const COOKIE_NAME = 'resolvedesk_session';
const SESSION_TTL_SECONDS = 8 * 60 * 60;
export const PUBLIC_DAILY_TICKET_CAP = 20;
const PDF_MAX_BYTES = 5 * 1024 * 1024;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const moduleDirectory = fileURLToPath(new URL('.', import.meta.url));
const pdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PDF_MAX_BYTES, files: 1, fields: 1, fieldSize: 200 }
});

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const validText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const publicSlug = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const stripPdfPageMarkers = text =>
  text.replace(/^[ \t]*--[ \t]*\d+[ \t]+of[ \t]+\d+[ \t]*--[ \t]*$/gim, '').trim();

export function parseTrustProxyHops(value = process.env.TRUST_PROXY_HOPS) {
  if (value === undefined || value.trim() === '') return 0;
  if (!/^\d+$/.test(value.trim())) throw new Error('TRUST_PROXY_HOPS must be an integer from 0 to 10');
  const hops = Number(value);
  if (!Number.isSafeInteger(hops) || hops > 10)
    throw new Error('TRUST_PROXY_HOPS must be an integer from 0 to 10');
  return hops;
}

async function insertDocumentChunks(database, orgId, title, parts, embedding) {
  const distinctParts = [...new Set(parts.map(part => part.trim()).filter(Boolean))];
  const vectors = [];
  for (const part of distinctParts) vectors.push(await embedding(part));
  const client = await database.connect();
  let transactionStarted = false;
  let inserted = 0;
  try {
    await client.query('begin');
    transactionStarted = true;
    const { rows: [document] } = await client.query(
      'insert into documents(org_id,title) values($1,$2) returning id',
      [orgId, title]);
    for (let index = 0; index < distinctParts.length; index++) {
      const { vector, model } = vectors[index];
      const { rows: [created] } = await client.query(
        `insert into chunks(org_id,title,body,embedding,embedding_model)
         values($1,$2,$3,$4::vector,$5) on conflict do nothing returning id`,
        [orgId, title, distinctParts[index], `[${vector.join(',')}]`, model]);
      let chunkId = created?.id;
      if (chunkId) inserted++;
      else {
        const { rows: [existing] } = await client.query(
          'select id from chunks where org_id=$1 and body=$2',
          [orgId, distinctParts[index]]);
        if (!existing) throw new Error('Unable to associate the uploaded document chunk');
        chunkId = existing.id;
      }
      await client.query(
        `insert into document_chunks(document_id,chunk_id) values($1,$2)
         on conflict do nothing`,
        [document.id, chunkId]);
    }
    await client.query('commit');
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) {
      try { await client.query('rollback'); } catch {}
    }
    throw error;
  } finally {
    client.release();
  }
  return inserted;
}

async function insertPublicTicket(database, orgId, email, question, dailyCap) {
  const client = await database.connect();
  let transactionStarted = false;
  try {
    await client.query('begin');
    transactionStarted = true;
    await client.query('select pg_advisory_xact_lock(1380201291, $1)', [orgId]);
    const { rows: [count] } = await client.query(
      `select count(*)::int as count from tickets
       where org_id=$1 and is_public=true
         and created_at >= (date_trunc('day', now() at time zone 'UTC') at time zone 'UTC')`,
      [orgId]);
    if (count.count >= dailyCap) {
      await client.query('rollback');
      transactionStarted = false;
      return false;
    }
    await client.query(
      'insert into tickets(org_id,question,customer_email,is_public) values($1,$2,$3,true)',
      [orgId, question, email]);
    await client.query('commit');
    transactionStarted = false;
    return true;
  } catch (error) {
    if (transactionStarted) {
      try { await client.query('rollback'); } catch {}
    }
    throw error;
  } finally {
    client.release();
  }
}

function rateAllowed(buckets, key, limit, windowMs) {
  const now = Date.now();
  const timestamps = (buckets.get(key) || []).filter(time => now - time < windowMs);
  if (timestamps.length >= limit) {
    buckets.set(key, timestamps);
    return false;
  }
  timestamps.push(now);
  buckets.set(key, timestamps);
  return true;
}

function sessionCookie(token, maxAge) {
  const secure = process.env.NODE_ENV === 'production' ||
    process.env.SESSION_COOKIE_SECURE === 'true';
  return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function sessionToken(req) {
  const prefix = `${COOKIE_NAME}=`;
  const cookie = (req.headers.cookie || '').split(';').map(part => part.trim())
    .find(part => part.startsWith(prefix));
  return cookie ? cookie.slice(prefix.length) : null;
}

function userView(user) {
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    organization: user.organization,
    organizationCode: user.organization_code
  };
}

export function createApp({
  database = db,
  embedding = embed,
  publicLimit = 5,
  publicWindowMs = 60_000,
  publicDailyCap = PUBLIC_DAILY_TICKET_CAP
} = {}) {
  const app = express();
  app.set('trust proxy', parseTrustProxyHops());
  const loginAttempts = new Map();
  const publicAttempts = new Map();
  const authenticate = wrap(async (req, res, next) => {
    const token = sessionToken(req);
    if (!token) return res.status(401).json({ error: 'authentication required' });
    const tokenHash = hashSessionToken(token);
    const { rows: [user] } = await database.query(
      `select s.user_id, s.org_id, s.id as session_hash,
              u.email, u.role, o.name as organization, o.public_slug as organization_code
       from sessions s
       join users u on u.id=s.user_id and u.org_id=s.org_id
       join orgs o on o.id=s.org_id
       where s.id=$1 and s.expires_at>now()`,
      [tokenHash]);
    if (!user) {
      res.append('Set-Cookie', sessionCookie('', 0));
      return res.status(401).json({ error: 'authentication required' });
    }
    req.auth = {
      userId: user.user_id,
      orgId: user.org_id,
      email: user.email,
      role: user.role,
      organization: user.organization,
      organizationCode: user.organization_code,
      sessionHash: user.session_hash
    };
    return next();
  });
  const requireRole = role => (req, res, next) => {
    if (req.auth.role !== role) return res.status(403).json({ error: 'forbidden' });
    return next();
  };

  app.use(express.json({ limit: '100kb' }), express.static('public'));
  app.get('/support/:slug', wrap(async (req, res) => {
    if (!publicSlug(req.params.slug)) return res.status(404).end();
    const { rowCount } = await database.query(
      'select id from orgs where public_slug=$1',
      [req.params.slug]);
    if (!rowCount) return res.status(404).end();
    return res.sendFile(resolvePath(moduleDirectory, '..', 'public', 'support.html'));
  }));
  app.post('/api/auth/login', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!rateAllowed(loginAttempts, req.ip, 10, 60_000))
      return res.status(429).json({ error: 'slow down' });
    const organizationCode = req.body?.organization;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = req.body?.password;
    if (!publicSlug(organizationCode) || !EMAIL_PATTERN.test(email) || email.length > 254 ||
        typeof password !== 'string' || password.length > 1024)
      return res.status(400).json({ error: 'organization, email and password are required' });
    const { rows: [user] } = await database.query(
      `select u.id, u.org_id, u.email, u.password_hash, u.role,
              o.name as organization, o.public_slug as organization_code
       from orgs o join users u on u.org_id=o.id
       where o.public_slug=$1 and u.email=$2`,
      [organizationCode, email]);
    if (!user || !await verifyPassword(password, user.password_hash))
      return res.status(401).json({ error: 'invalid credentials' });

    const token = newSessionToken();
    const tokenHash = hashSessionToken(token);
    await database.query('delete from sessions where org_id=$1 and expires_at<=now()', [user.org_id]);
    await database.query(
      'insert into sessions(id,org_id,user_id,expires_at) values($1,$2,$3,now()+interval \'8 hours\')',
      [tokenHash, user.org_id, user.id]);
    res.append('Set-Cookie', sessionCookie(token, SESSION_TTL_SECONDS));
    return res.json({ user: userView(user) });
  }));
  app.get('/api/auth/me', authenticate, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ user: {
      id: req.auth.userId,
      email: req.auth.email,
      role: req.auth.role,
      organization: req.auth.organization,
      organizationCode: req.auth.organizationCode
    } });
  });
  app.post('/api/auth/logout', authenticate, wrap(async (req, res) => {
    await database.query(
      'delete from sessions where id=$1 and org_id=$2 and user_id=$3',
      [req.auth.sessionHash, req.auth.orgId, req.auth.userId]);
    res.append('Set-Cookie', sessionCookie('', 0));
    return res.json({ ok: true });
  }));
  app.get('/metrics', authenticate, (req, res) =>
    res.sendFile(resolvePath(moduleDirectory, '..', 'public', 'metrics.html')));
  app.post('/api/public/tickets', wrap(async (req, res) => {
    if (!rateAllowed(publicAttempts, req.ip, publicLimit, publicWindowMs))
      return res.status(429).json({ error: 'slow down' });
    const slug = req.body?.organization;
    const question = req.body?.question;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!publicSlug(slug) || !validText(question, 2000) ||
        !EMAIL_PATTERN.test(email) || email.length > 254)
      return res.status(400).json({ error: 'organization, valid email and question are required' });
    const { rows: [org] } = await database.query(
      'select id from orgs where public_slug=$1',
      [slug]);
    if (!org) return res.status(404).json({ error: 'support form not found' });
    const accepted = await insertPublicTicket(
      database, org.id, email, question.trim(), publicDailyCap);
    if (!accepted) return res.status(429).json({ error: 'daily ticket limit reached' });
    return res.status(202).json({ ok: true });
  }));

  app.use('/api', authenticate);
  app.get('/api/docs', requireRole('admin'), wrap(async (req, res) => {
    const { rows } = await database.query(
      `select d.id,d.title,d.created_at as "createdAt",
              count(dc.chunk_id)::int as "chunkCount"
       from documents d
       left join document_chunks dc on dc.document_id=d.id
       where d.org_id=$1
       group by d.id
       order by d.created_at desc,d.id desc`,
      [req.auth.orgId]);
    return res.json(rows);
  }));
  app.delete('/api/docs/:id', requireRole('admin'), wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1)
      return res.status(400).json({ error: 'valid document id required' });
    const client = await database.connect();
    let transactionStarted = false;
    try {
      await client.query('begin');
      transactionStarted = true;
      const { rowCount: documentCount } = await client.query(
        'select id from documents where id=$1 and org_id=$2 for update',
        [id, req.auth.orgId]);
      if (!documentCount) {
        await client.query('rollback');
        transactionStarted = false;
        return res.status(404).json({ error: 'document not found' });
      }
      await client.query(
        `update chunks c
         set title=(
           select d.title
           from document_chunks dc
           join documents d on d.id=dc.document_id
           where dc.chunk_id=c.id and d.org_id=$2 and d.id<>$1
           order by d.created_at desc,d.id desc
           limit 1
         )
         where c.org_id=$2
           and exists (
             select 1 from document_chunks dc
             where dc.chunk_id=c.id and dc.document_id=$1
           )
           and exists (
             select 1 from document_chunks dc
             join documents d on d.id=dc.document_id
             where dc.chunk_id=c.id and d.org_id=$2 and d.id<>$1
           )`,
        [id, req.auth.orgId]);
      await client.query('delete from documents where id=$1 and org_id=$2', [id, req.auth.orgId]);
      await client.query(
        `delete from chunks c
         where c.org_id=$1
           and not exists (select 1 from document_chunks dc where dc.chunk_id=c.id)`,
        [req.auth.orgId]);
      await client.query('commit');
      transactionStarted = false;
      return res.json({ ok: true });
    } catch (error) {
      if (transactionStarted) {
        try { await client.query('rollback'); } catch {}
      }
      throw error;
    } finally {
      client.release();
    }
  }));
  app.get('/api/agents', requireRole('admin'), wrap(async (req, res) => {
    const { rows } = await database.query(
      `select id,email,created_at as "createdAt"
       from users where org_id=$1 and role='agent' order by email`,
      [req.auth.orgId]);
    return res.json(rows);
  }));
  app.post('/api/docs', requireRole('admin'), wrap(async (req, res) => {
    const { title, body } = req.body || {};
    if (!validText(title, 200) || !validText(body, 50_000))
      return res.status(400).json({ error: 'title and body required' });
    const parts = body.split(/\n\s*\n/).filter(part => part.trim()).map(part => part.trim());
    const chunks = await insertDocumentChunks(database, req.auth.orgId, title.trim(), parts, embedding);
    return res.status(201).json({ ok: true, chunks });
  }));
  app.post('/api/docs/pdf', requireRole('admin'), pdfUpload.single('file'), wrap(async (req, res) => {
    const title = req.body?.title;
    if (!validText(title, 200) || !req.file)
      return res.status(400).json({ error: 'title and PDF file required' });
    if (req.file.mimetype !== 'application/pdf' ||
        req.file.buffer.subarray(0, 5).toString('ascii') !== '%PDF-')
      return res.status(400).json({ error: 'a valid PDF file is required' });
    const parser = new PDFParse({ data: req.file.buffer });
    let text;
    try {
      text = stripPdfPageMarkers((await parser.getText()).text);
    } catch {
      return res.status(400).json({ error: 'unable to extract text from PDF' });
    } finally {
      await parser.destroy();
    }
    if (!validText(text, 50_000))
      return res.status(400).json({ error: 'PDF contains no usable text or exceeds 50000 characters' });
    const parts = text.split(/\n\s*\n/).filter(part => part.trim()).map(part => part.trim());
    const chunks = await insertDocumentChunks(database, req.auth.orgId, title.trim(), parts, embedding);
    return res.status(201).json({ ok: true, chunks });
  }));
  app.post('/api/agents', requireRole('admin'), wrap(async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = req.body?.password;
    if (!EMAIL_PATTERN.test(email) || email.length > 254 || !validPassword(password))
      return res.status(400).json({ error: 'valid email and a 12-1024 byte password are required' });
    const passwordHash = await hashPassword(password);
    try {
      const { rows: [agent] } = await database.query(
        `insert into users(org_id,email,password_hash,role)
         values($1,$2,$3,'agent') returning id,email,role`,
        [req.auth.orgId, email, passwordHash]);
      return res.status(201).json({ user: agent });
    } catch (error) {
      if (error.code === '23505') return res.status(409).json({ error: 'user already exists in this organization' });
      throw error;
    }
  }));
  app.post('/api/tickets', wrap(async (req, res) => {
    if (!validText(req.body?.question, 2000))
      return res.status(400).json({ error: 'question required' });
    const { rows: [ticket] } = await database.query(
      'insert into tickets(org_id,question) values($1,$2) returning id',
      [req.auth.orgId, req.body.question.trim()]);
    return res.status(202).json(ticket);
  }));
  app.get('/api/tickets', wrap(async (req, res) => {
    const { rows } = await database.query(
      'select * from tickets where org_id=$1 order by id desc limit 50',
      [req.auth.orgId]);
    return res.json(rows);
  }));
  app.put('/api/tickets/:id/draft', wrap(async (req, res) => {
    const id = Number(req.params.id);
    const draft = req.body?.draft;
    if (!Number.isSafeInteger(id) || id < 1 || !validText(draft, 10_000))
      return res.status(400).json({ error: 'ticket id and draft are required' });
    const { rowCount } = await database.query(
      `update tickets set draft=$1
       where id=$2 and org_id=$3 and status='review'`,
      [draft.trim(), id, req.auth.orgId]);
    return res.status(rowCount ? 200 : 409).json({ ok: !!rowCount });
  }));
  app.post('/api/tickets/:id/:action', wrap(async (req, res) => {
    const status = { approve: 'approved', reject: 'rejected' }[req.params.action];
    const id = Number(req.params.id);
    if (!status || !Number.isSafeInteger(id) || id < 1) return res.status(404).end();
    const { rowCount } = await database.query(
      `update tickets set status=$1
       where id=$2 and org_id=$3 and status='review'`,
      [status, id, req.auth.orgId]);
    return res.status(rowCount ? 200 : 409).json({ ok: !!rowCount });
  }));
  app.get('/api/metrics', wrap(async (req, res) => {
    const { rows: [totals] } = await database.query(
      `select count(*)::int as ticket_count,
              count(*) filter (where status='review')::int as review_count,
              count(*) filter (where status='escalated')::int as escalated_count,
              coalesce(sum(input_tokens),0)::bigint as input_tokens,
              coalesce(sum(output_tokens),0)::bigint as output_tokens,
              coalesce(sum(cost_usd),0)::numeric(18,10) as cost_usd,
              count(*) filter (where cost_usd is not null)::int as cost_recorded_tickets,
              count(*) filter (where latency_ms is not null and cost_usd is null)::int
                as cost_unrecorded_tickets,
              percentile_cont(0.50) within group (order by latency_ms)
                filter (where latency_ms is not null) as p50_latency_ms,
              percentile_cont(0.95) within group (order by latency_ms)
                filter (where latency_ms is not null) as p95_latency_ms
       from tickets where org_id=$1`,
      [req.auth.orgId]);
    const costConfigured = configuredCostRates() !== null;
    return res.json({
      ticketCount: totals.ticket_count,
      reviewCount: totals.review_count,
      escalatedCount: totals.escalated_count,
      inputTokens: Number(totals.input_tokens),
      outputTokens: Number(totals.output_tokens),
      costUsd: costConfigured ? Number(totals.cost_usd) : null,
      costConfigured,
      costRecordedTicketCount: totals.cost_recorded_tickets,
      costUnrecordedTicketCount: totals.cost_unrecorded_tickets,
      p50LatencyMs: totals.p50_latency_ms === null ? null : Number(totals.p50_latency_ms),
      p95LatencyMs: totals.p95_latency_ms === null ? null : Number(totals.p95_latency_ms)
    });
  }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    console.error(JSON.stringify({ event: 'request_failed', error: error.name || 'Error' }));
    if (error instanceof multer.MulterError) {
      const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return res.status(status).json({ error: error.code === 'LIMIT_FILE_SIZE'
        ? 'PDF exceeds the 5 MB limit' : 'invalid PDF upload' });
    }
    return res.status(500).json({ error: 'server error' });
  });
  return app;
}
