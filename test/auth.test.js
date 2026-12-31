import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { db } from '../src/db.js';
import { createApp, parseTrustProxyHops, PUBLIC_DAILY_TICKET_CAP } from '../src/app.js';
import { hashPassword, verifyPassword } from '../src/auth.js';

const orgA = 'a'.repeat(32);
const orgB = 'b'.repeat(32);
const adminPassword = 'correct-horse-admin';
const agentPassword = 'correct-horse-agent';
let server;
let origin;
let orgAId;
let orgBId;

async function post(path, body, cookie) {
  return fetch(`${origin}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {})
    },
    body: JSON.stringify(body)
  });
}

function makePdf(text) {
  const escaped = text.replace(/[\\()]/g, '\\$&');
  const stream = `BT /F1 18 Tf 20 100 Td (${escaped}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream`
  ];
  let document = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(document, 'ascii'));
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(document, 'ascii');
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1))
    document += `${String(offset).padStart(10, '0')} 00000 n \n`;
  document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(document, 'ascii');
}

async function signIn(organization, email, password) {
  const response = await post('/api/auth/login', { organization, email, password });
  const setCookie = response.headers.get('set-cookie');
  return {
    response,
    cookie: setCookie ? setCookie.split(';')[0] : null
  };
}

before(async () => {
  await db.query(readFileSync('schema.sql', 'utf8'));
  const { rows: [info] } = await db.query('select current_database() as name');
  assert.equal(info.name, 'resolvedesk_test');
  await db.query('truncate sessions, users, tickets, chunks, orgs cascade');
  const { rows: [first] } = await db.query(
    'insert into orgs(name,key_hash,public_slug) values($1,null,$2) returning id',
    ['Tenant A', orgA]);
  const { rows: [second] } = await db.query(
    'insert into orgs(name,key_hash,public_slug) values($1,null,$2) returning id',
    ['Tenant B', orgB]);
  orgAId = first.id;
  orgBId = second.id;
  await db.query(
    `insert into users(org_id,email,password_hash,role) values
     ($1,'admin@example.test',$2,'admin'),
     ($3,'other-admin@example.test',$4,'admin')`,
    [first.id, await hashPassword(adminPassword), second.id, await hashPassword(adminPassword)]);
  const app = createApp({
    database: db,
    embedding: async () => ({ model: 'mock:auth-test', vector: [1] }),
    publicLimit: 2
  });
  server = app.listen(0);
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await db.end();
});

test('admin and agent sessions enforce roles and isolate tenant data', async () => {
  const adminLogin = await signIn(orgA, 'ADMIN@example.test', adminPassword);
  assert.equal(adminLogin.response.status, 200);
  assert.match(adminLogin.response.headers.get('set-cookie'), /HttpOnly/i);
  assert.match(adminLogin.response.headers.get('set-cookie'), /SameSite=Strict/i);
  assert.ok(adminLogin.cookie);
  const admin = await adminLogin.response.json();
  assert.equal(admin.user.role, 'admin');
  assert.equal(admin.user.organizationCode, orgA);
  const adminSessionRow = await db.query('select id from sessions where org_id=$1', [orgAId]);
  assert.notEqual(adminSessionRow.rows[0].id, adminLogin.cookie.split('=')[1]);

  const badLogin = await signIn(orgA, 'admin@example.test', 'wrong password');
  assert.equal(badLogin.response.status, 401);

  const createdAgent = await post('/api/agents', {
    email: 'agent@example.test',
    password: agentPassword
  }, adminLogin.cookie);
  assert.equal(createdAgent.status, 201);
  const listedAgents = await fetch(`${origin}/api/agents`, {
    headers: { cookie: adminLogin.cookie }
  });
  assert.equal(listedAgents.status, 200);
  assert.deepEqual((await listedAgents.json()).map(agent => agent.email), ['agent@example.test']);
  const agentListForbidden = await fetch(`${origin}/api/agents`, {
    headers: { cookie: (await signIn(orgA, 'agent@example.test', agentPassword)).cookie }
  });
  assert.equal(agentListForbidden.status, 403);
  const storedAgent = await db.query(
    'select password_hash,role from users where org_id=$1 and email=$2',
    [orgAId, 'agent@example.test']);
  assert.equal(storedAgent.rows[0].role, 'agent');
  assert.notEqual(storedAgent.rows[0].password_hash, agentPassword);
  assert.equal(await verifyPassword(agentPassword, storedAgent.rows[0].password_hash), true);

  const agentLogin = await signIn(orgA, 'agent@example.test', agentPassword);
  assert.equal(agentLogin.response.status, 200);
  const agentCookie = agentLogin.cookie;
  assert.ok(agentCookie);
  assert.equal((await post('/api/agents', {
    email: 'second-agent@example.test',
    password: 'another-correct-pass'
  }, agentCookie)).status, 403);
  assert.equal((await post('/api/docs', {
    title: 'Forbidden upload',
    body: 'Agent must not upload docs.'
  }, agentCookie)).status, 403);
  assert.equal((await post('/api/docs', {
    title: 'Allowed guide',
    body: 'Admins upload tenant-owned help documents.'
  }, adminLogin.cookie)).status, 201);
  assert.equal((await fetch(`${origin}/api/docs`, {
    headers: { cookie: agentCookie }
  })).status, 403);
  const listedDocuments = await fetch(`${origin}/api/docs`, {
    headers: { cookie: adminLogin.cookie }
  });
  assert.equal(listedDocuments.status, 200);
  const [allowedGuide] = await listedDocuments.json();
  assert.equal(allowedGuide.title, 'Allowed guide');
  assert.equal(allowedGuide.chunkCount, 1);
  assert.equal(typeof allowedGuide.createdAt, 'string');
  assert.equal((await fetch(`${origin}/api/docs/${allowedGuide.id}`, {
    method: 'DELETE', headers: { cookie: agentCookie }
  })).status, 403);

  const ownTicket = await post('/api/tickets', { question: 'Tenant A question' }, adminLogin.cookie);
  assert.equal(ownTicket.status, 202);
  const ownId = (await ownTicket.json()).id;
  await db.query('update tickets set status=$1 where id=$2 and org_id=$3', ['review', ownId, orgAId]);
  const otherTicket = await db.query(
    `insert into tickets(org_id,question,status) values($1,$2,'review') returning id`,
    [orgBId, 'Tenant B private question']);
  const agentQueue = await fetch(`${origin}/api/tickets`, { headers: { cookie: agentCookie } });
  const agentTickets = await agentQueue.json();
  assert.deepEqual(agentTickets.map(ticket => ticket.id), [ownId]);
  const edited = await fetch(`${origin}/api/tickets/${ownId}/draft`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie: agentCookie },
    body: JSON.stringify({ draft: 'Updated and reviewed response.' })
  });
  assert.equal(edited.status, 200);
  assert.equal((await db.query('select draft from tickets where id=$1', [ownId])).rows[0].draft,
    'Updated and reviewed response.');
  assert.equal((await fetch(`${origin}/api/tickets/${otherTicket.rows[0].id}/draft`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie: agentCookie },
    body: JSON.stringify({ draft: 'Cross-tenant edit' })
  })).status, 409);
  assert.equal((await post(`/api/tickets/${otherTicket.rows[0].id}/approve`, {}, agentCookie)).status, 409);
  assert.equal((await post(`/api/tickets/${ownId}/approve`, {}, agentCookie)).status, 200);
  const finalized = await db.query('select status,draft from tickets where id=$1 and org_id=$2', [ownId, orgAId]);
  assert.deepEqual(finalized.rows[0], {
    status: 'approved',
    draft: 'Updated and reviewed response.'
  });
  const rejectedTicket = await db.query(
    `insert into tickets(org_id,question,status,draft) values($1,$2,'review',$3) returning id`,
    [orgAId, 'Tenant A rejection case', 'Final rejected response.']);
  assert.equal((await post(`/api/tickets/${rejectedTicket.rows[0].id}/reject`, {}, agentCookie)).status, 200);
  const updatedQueue = await fetch(`${origin}/api/tickets`, {
    headers: { cookie: agentCookie }
  });
  const updatedRows = await updatedQueue.json();
  assert.equal(updatedRows.find(ticket => ticket.id === ownId).status, 'approved');
  assert.equal(updatedRows.find(ticket => ticket.id === rejectedTicket.rows[0].id).status, 'rejected');
  assert.equal(updatedRows.find(ticket => ticket.id === rejectedTicket.rows[0].id).draft,
    'Final rejected response.');

  const otherLogin = await signIn(orgB, 'other-admin@example.test', adminPassword);
  assert.equal(otherLogin.response.status, 200);
  const otherQueue = await fetch(`${origin}/api/tickets`, { headers: { cookie: otherLogin.cookie } });
  const otherTickets = await otherQueue.json();
  assert.deepEqual(otherTickets.map(ticket => ticket.id), [otherTicket.rows[0].id]);
  const otherAgents = await fetch(`${origin}/api/agents`, {
    headers: { cookie: otherLogin.cookie }
  });
  assert.deepEqual(await otherAgents.json(), []);
  const otherDocuments = await fetch(`${origin}/api/docs`, {
    headers: { cookie: otherLogin.cookie }
  });
  assert.deepEqual(await otherDocuments.json(), []);

  assert.equal((await post('/api/auth/logout', {}, agentCookie)).status, 200);
  assert.equal((await fetch(`${origin}/api/auth/me`, { headers: { cookie: agentCookie } })).status, 401);
});

test('public support form is rate-limited and cannot list tickets', async () => {
  const page = await fetch(`${origin}/support/${orgA}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /type="email" required/);

  for (let count = 0; count < 2; count++) {
    const response = await post('/api/public/tickets', {
      organization: orgA,
      email: `customer${count}@example.test`,
      question: `Public customer question ${count}`
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ok: true });
  }
  const limited = await post('/api/public/tickets', {
    organization: orgA,
    email: 'customer@example.test',
    question: 'One too many'
  });
  assert.equal(limited.status, 429);

  assert.equal((await fetch(`${origin}/api/tickets`)).status, 401);
  assert.equal((await fetch(`${origin}/api/tickets`, {
    headers: { 'x-api-key': 'legacy-api-key' }
  })).status, 401);
  assert.equal((await fetch(`${origin}/api/public/tickets?organization=${orgB}`)).status, 401);
  const { rows } = await db.query(
    'select count(*)::int as count from tickets where org_id=$1 and question like $2',
    [orgAId, 'Public customer question%']);
  assert.equal(rows[0].count, 2);
  const orgAStaff = await signIn(orgA, 'admin@example.test', adminPassword);
  const ownQueue = await fetch(`${origin}/api/tickets`, {
    headers: { cookie: orgAStaff.cookie }
  });
  const publicRows = (await ownQueue.json()).filter(ticket => ticket.is_public);
  assert.deepEqual(publicRows.map(ticket => ticket.customer_email).sort(),
    ['customer0@example.test', 'customer1@example.test']);
  const orgBStaff = await signIn(orgB, 'other-admin@example.test', adminPassword);
  const otherQueueAfterPublic = await fetch(`${origin}/api/tickets`, {
    headers: { cookie: orgBStaff.cookie }
  });
  assert.equal((await otherQueueAfterPublic.json()).some(ticket => ticket.customer_email), false);
});

test('daily cap is UTC-based per organization and proxy trust is configurable', async () => {
  assert.equal(PUBLIC_DAILY_TICKET_CAP, 20);
  assert.equal(parseTrustProxyHops(''), 0);
  assert.equal(parseTrustProxyHops('2'), 2);
  assert.throws(() => parseTrustProxyHops('true'), /TRUST_PROXY_HOPS/);
  const previous = process.env.TRUST_PROXY_HOPS;
  process.env.TRUST_PROXY_HOPS = '1';
  const limitedApp = createApp({
    database: db,
    embedding: async () => ({ model: 'mock:cap-test', vector: [1] }),
    publicLimit: 100,
    publicDailyCap: 2
  });
  assert.equal(limitedApp.get('trust proxy'), 1);
  const limitedServer = limitedApp.listen(0);
  await new Promise((resolve, reject) => {
    limitedServer.once('listening', resolve);
    limitedServer.once('error', reject);
  });
  const limitedOrigin = `http://127.0.0.1:${limitedServer.address().port}`;
  const submit = (organization, question) => fetch(`${limitedOrigin}/api/public/tickets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ organization, email: 'cap-test@example.test', question })
  });
  try {
    await db.query('delete from tickets where is_public=true and org_id in ($1,$2)', [orgAId, orgBId]);
    const invalidEmail = await fetch(`${limitedOrigin}/api/public/tickets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        organization: orgA, email: 'not-an-email', question: 'Customer needs help'
      })
    });
    assert.equal(invalidEmail.status, 400);
    assert.equal((await submit(orgA, '')).status, 400);
    const orgAResults = await Promise.all([
      submit(orgA, 'Org A daily cap 1'),
      submit(orgA, 'Org A daily cap 2'),
      submit(orgA, 'Org A over daily cap')
    ]);
    assert.deepEqual(orgAResults.map(response => response.status).sort(),
      [202, 202, 429]);
    const overA = orgAResults.find(response => response.status === 429);
    assert.equal((await overA.json()).error, 'daily ticket limit reached');
    const orgBResults = await Promise.all([
      submit(orgB, 'Org B daily cap 1'),
      submit(orgB, 'Org B daily cap 2'),
      submit(orgB, 'Org B over daily cap')
    ]);
    assert.deepEqual(orgBResults.map(response => response.status).sort(),
      [202, 202, 429]);
  } finally {
    await new Promise(resolve => limitedServer.close(resolve));
    if (previous === undefined) delete process.env.TRUST_PROXY_HOPS;
    else process.env.TRUST_PROXY_HOPS = previous;
  }
});

test('PDF uploads extract text and text document inserts roll back atomically', async () => {
  const staff = await signIn(orgA, 'admin@example.test', adminPassword);
  const repeatedBody = 'Gift cards are valid for 12 months.';
  const repeatedUploads = await Promise.all([
    post('/api/docs', {
      title: 'Gift cards',
      body: `${repeatedBody}\n\n${repeatedBody}`
    }, staff.cookie),
    post('/api/docs', {
      title: 'Gift card copy',
      body: repeatedBody
    }, staff.cookie)
  ]);
  assert.deepEqual(repeatedUploads.map(response => response.status), [201, 201]);
  const repeatedRows = await db.query(
    'select count(*)::int as count from chunks where org_id=$1 and body=$2',
    [orgAId, repeatedBody]);
  assert.equal(repeatedRows.rows[0].count, 1);
  const listedDocuments = await fetch(`${origin}/api/docs`, {
    headers: { cookie: staff.cookie }
  });
  const textDocuments = (await listedDocuments.json()).filter(document =>
    ['Gift cards', 'Gift card copy'].includes(document.title));
  assert.equal(textDocuments.length, 2);
  assert.ok(textDocuments.every(document => document.chunkCount === 1));
  const orgBStaff = await signIn(orgB, 'other-admin@example.test', adminPassword);
  assert.equal((await post('/api/docs', {
    title: 'Org B gift cards',
    body: repeatedBody
  }, orgBStaff.cookie)).status, 201);
  const orgBDocuments = await fetch(`${origin}/api/docs`, {
    headers: { cookie: orgBStaff.cookie }
  });
  const [orgBDocument] = await orgBDocuments.json();
  assert.equal(orgBDocument.title, 'Org B gift cards');
  assert.equal((await fetch(`${origin}/api/docs/${orgBDocument.id}`, {
    method: 'DELETE', headers: { cookie: staff.cookie }
  })).status, 404);
  const firstTextDocument = textDocuments.find(document => document.title === 'Gift cards');
  const secondTextDocument = textDocuments.find(document => document.title === 'Gift card copy');
  assert.equal((await fetch(`${origin}/api/docs/${firstTextDocument.id}`, {
    method: 'DELETE', headers: { cookie: staff.cookie }
  })).status, 200);
  assert.equal((await db.query(
    'select count(*)::int as count from chunks where org_id=$1 and body=$2',
    [orgAId, repeatedBody])).rows[0].count, 1);
  assert.equal((await db.query(
    'select title from chunks where org_id=$1 and body=$2',
    [orgAId, repeatedBody])).rows[0].title, 'Gift card copy');
  assert.equal((await fetch(`${origin}/api/docs/${secondTextDocument.id}`, {
    method: 'DELETE', headers: { cookie: staff.cookie }
  })).status, 200);
  assert.equal((await db.query(
    'select count(*)::int as count from chunks where org_id=$1 and body=$2',
    [orgAId, repeatedBody])).rows[0].count, 0);
  const crossTenantRows = await db.query(
    'select count(*)::int as count from chunks where org_id=$1 and body=$2',
    [orgBId, repeatedBody]);
  assert.equal(crossTenantRows.rows[0].count, 1);

  const pdfForm = new FormData();
  pdfForm.append('title', 'PDF support guide');
  pdfForm.append('file', new Blob([makePdf('PDF support guide has account instructions.')],
    { type: 'application/pdf' }), 'guide.pdf');
  const pdfResponse = await fetch(`${origin}/api/docs/pdf`, {
    method: 'POST', headers: { cookie: staff.cookie }, body: pdfForm
  });
  assert.equal(pdfResponse.status, 201, await pdfResponse.text());
  const pdfChunks = await db.query(
    'select body from chunks where org_id=$1 and title=$2',
    [orgAId, 'PDF support guide']);
  assert.ok(pdfChunks.rows.some(row => /PDF support guide has account instructions/.test(row.body)));
  assert.equal(pdfChunks.rows.some(row => /^--\s*\d+\s+of\s+\d+\s*--$/i.test(row.body.trim())), false);

  let embeddings = 0;
  const failingApp = createApp({
    database: db,
    embedding: async () => ({
      model: 'mock:transaction-test',
      vector: ++embeddings === 1 ? [0.5] : ['invalid']
    })
  });
  const failingServer = failingApp.listen(0);
  await new Promise((resolve, reject) => {
    failingServer.once('listening', resolve);
    failingServer.once('error', reject);
  });
  try {
    const failed = await fetch(`http://127.0.0.1:${failingServer.address().port}/api/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: staff.cookie },
      body: JSON.stringify({
        title: 'Atomic text guide',
        body: 'First valid paragraph.\n\nSecond invalid paragraph.'
      })
    });
    assert.equal(failed.status, 500);
    assert.equal((await db.query(
      'select count(*)::int as count from chunks where org_id=$1 and title=$2',
      [orgAId, 'Atomic text guide'])).rows[0].count, 0);
    assert.equal((await db.query(
      'select count(*)::int as count from documents where org_id=$1 and title=$2',
      [orgAId, 'Atomic text guide'])).rows[0].count, 0);
  } finally {
    await new Promise(resolve => failingServer.close(resolve));
  }
});

test('metrics and metrics page expose only the authenticated organization totals', async () => {
  const inputRate = process.env.LLM_INPUT_COST_PER_1M;
  const outputRate = process.env.LLM_OUTPUT_COST_PER_1M;
  process.env.LLM_INPUT_COST_PER_1M = '1';
  process.env.LLM_OUTPUT_COST_PER_1M = '2';
  try {
    await db.query(
      `update tickets set input_tokens=100, output_tokens=50, cost_usd=0.0002, latency_ms=300
       where org_id=$1 and question=$2`,
      [orgAId, 'Tenant A question']);
    await db.query(
      `update tickets set input_tokens=900, output_tokens=900, cost_usd=0.0027, latency_ms=900
       where org_id=$1 and question=$2`,
      [orgBId, 'Tenant B private question']);
    const staff = await signIn(orgA, 'admin@example.test', adminPassword);
    const response = await fetch(`${origin}/api/metrics`, {
      headers: { cookie: staff.cookie }
    });
    assert.equal(response.status, 200);
    const metrics = await response.json();
    assert.equal(metrics.inputTokens, 100);
    assert.equal(metrics.outputTokens, 50);
    assert.equal(metrics.costConfigured, true);
    assert.equal(metrics.costUsd, 0.0002);
    assert.equal(metrics.costRecordedTicketCount, 1);
    assert.equal(metrics.costUnrecordedTicketCount, 0);
    assert.equal(metrics.p50LatencyMs, 300);
    assert.equal(metrics.p95LatencyMs, 300);
    const page = await fetch(`${origin}/metrics`, { headers: { cookie: staff.cookie } });
    assert.equal(page.status, 200);
    const metricsPage = await page.text();
    assert.match(metricsPage, /Organization metrics/);
    assert.match(metricsPage, /id="cost-note"/);
    assert.doesNotMatch(metricsPage, /Cost coverage/);
  } finally {
    if (inputRate === undefined) delete process.env.LLM_INPUT_COST_PER_1M;
    else process.env.LLM_INPUT_COST_PER_1M = inputRate;
    if (outputRate === undefined) delete process.env.LLM_OUTPUT_COST_PER_1M;
    else process.env.LLM_OUTPUT_COST_PER_1M = outputRate;
  }
});
