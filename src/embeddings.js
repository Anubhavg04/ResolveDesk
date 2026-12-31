import { createHash } from 'node:crypto';

const MOCK_DIMENSIONS = 64;
export const EMBEDDING_TIMEOUT_MS = 20000;

function mockEmbedding(text) {
  const vector = Array(MOCK_DIMENSIONS).fill(0);
  const terms = text.toLowerCase().match(/[a-z0-9]+/g) || [];
  for (const term of terms) {
    const hash = createHash('sha256').update(term).digest();
    vector[hash.readUInt32BE(0) % MOCK_DIMENSIONS] += hash[4] & 1 ? 1 : -1;
  }
  const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (!magnitude) {
    vector[0] = 1;
    return vector;
  }
  return vector.map(value => Number((value / magnitude).toFixed(8)));
}

export function embeddingConfig() {
  const provider = (process.env.EMBEDDING_PROVIDER || 'mock').toLowerCase();
  const model = process.env.EMBEDDING_MODEL || (provider === 'mock' ? 'hash-v1' : '');
  return { provider, model, id: `${provider}:${model}` };
}

export async function embed(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('Embedding input must be non-empty text');
  const config = embeddingConfig();
  if (!config.model) throw new Error('EMBEDDING_MODEL is required for the selected provider');
  if (config.provider === 'mock') return { model: config.id, vector: mockEmbedding(text) };
  if (config.provider !== 'openai-compatible')
    throw new Error(`Unsupported embedding provider: ${config.provider}`);

  let res;
  try {
    res = await fetch(process.env.EMBEDDING_URL || 'https://api.openai.com/v1/embeddings', {
      method: 'POST',
      signal: AbortSignal.timeout(EMBEDDING_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        ...(process.env.EMBEDDING_KEY ? { authorization: `Bearer ${process.env.EMBEDDING_KEY}` } : {})
      },
      body: JSON.stringify({ model: config.model, input: text })
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : 'Error';
    throw new Error(`Embedding request failed (${name})`);
  }
  if (!res.ok) throw new Error(`Embedding provider ${res.status}`);
  let payload;
  try { payload = await res.json(); }
  catch { throw new Error('Embedding provider returned invalid JSON'); }
  const vector = payload && payload.data && payload.data[0] && payload.data[0].embedding;
  if (!Array.isArray(vector) || !vector.length || vector.some(value => !Number.isFinite(value)))
    throw new Error('Embedding provider returned an invalid vector');
  if (vector.every(value => value === 0)) throw new Error('Embedding provider returned a zero vector');
  return { model: config.id, vector };
}
