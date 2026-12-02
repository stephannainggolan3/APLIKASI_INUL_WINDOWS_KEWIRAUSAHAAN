// Dijalankan PALING AWAL di Cloudflare Workers, sebelum server.js dimuat:
// - salin Variables & Secrets Cloudflare ke process.env (dibaca server.js & db.js)
// - sisipkan isi file .sql (Workers tidak punya folder file)
import { env } from 'cloudflare:workers';
import schema from '../database/schema.sql';
import seed from '../database/seed.sql';

for (const [kunci, nilai] of Object.entries(env)) {
  if (typeof nilai === 'string') process.env[kunci] = nilai;
}
process.env.CLOUDFLARE_WORKER = '1';

globalThis.__BC_SQL__ = { 'schema.sql': schema, 'seed.sql': seed };
