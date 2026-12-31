const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL is required for tests');

let database;
try { database = new URL(testUrl); }
catch { throw new Error('TEST_DATABASE_URL must be a valid URL'); }
if (decodeURIComponent(database.pathname.replace(/^\//, '')) !== 'resolvedesk_test')
  throw new Error('Tests may run only against resolvedesk_test');

process.env.DATABASE_URL = testUrl;
process.env.EMBEDDING_PROVIDER = 'mock';
process.env.EMBEDDING_MODEL = 'hash-v1';
delete process.env.LLM_URL;
delete process.env.LLM_KEY;
delete process.env.LLM_MODEL;
