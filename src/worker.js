import { processOne } from './core.js';
import { db } from './db.js';
let running = true;
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { running = false; });
while (running) {
  try { if (await processOne()) continue; } catch (e) { console.error(e.message); }
  await new Promise(r => setTimeout(r, 1000));
}
await db.end();
