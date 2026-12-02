// Cloudflare Worker BoysClub IT
// - Tampilan (folder public/) disajikan langsung oleh Cloudflare (lihat wrangler.toml)
// - Request lain (/api/*, /admin) dijalankan oleh server Express yang sama dengan versi laptop
import './siapkan.js'; // harus diimpor sebelum server.js
import { httpServerHandler } from 'cloudflare:node';
import app from '../server.js';

app.listen(3000);
export default httpServerHandler({ port: 3000 });
