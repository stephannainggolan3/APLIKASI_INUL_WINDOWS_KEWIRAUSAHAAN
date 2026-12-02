// BoysClub IT - Server API pemesanan jasa IT
// Berjalan di laptop (`npm start`), Cloudflare Workers (cloudflare/worker.js)
// maupun Netlify Functions (netlify/functions/api.js).
const DI_CLOUDFLARE = !!process.env.CLOUDFLARE_WORKER;

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { db, init } = require('./db');

// ------------------------------------------------------- konfigurasi (.env)
const PORT = Number(process.env.PORT) || 3000;
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim(); // opsional
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
// Kode rahasia yang wajib diisi saat mendaftar (email + password) memakai email admin
const ADMIN_KODE = (process.env.ADMIN_KODE || '').trim();
const SESI_HARI = 30;
const scrypt = promisify(crypto.scrypt);

// Slot jam layanan yang tersedia setiap hari (istirahat 12:00)
const JAM_LAYANAN = ['08:00', '09:00', '10:00', '11:00', '13:00', '14:00', '15:00', '16:00'];
const STATUS = ['menunggu', 'dikonfirmasi', 'diproses', 'selesai', 'dibatalkan'];
const STATUS_BAYAR = ['belum', 'menunggu', 'lunas'];

// Waktu sekarang (WIB) di SQL - server database (Turso) memakai UTC
const SEKARANG = "datetime('now','+7 hours')";

let googleClient = null; // dimuat hanya jika login Google dipakai
function klienGoogle() {
  if (!googleClient) {
    const namaModul = 'google-auth-library'; // tidak ikut dibundel untuk Cloudflare
    const { OAuth2Client } = require(namaModul);
    googleClient = new OAuth2Client();
  }
  return googleClient;
}

const app = express();
// Di hosting (Cloudflare/Netlify/Railway/Render) aplikasi berada di belakang proxy HTTPS:
// agar cookie login bertanda Secure dan IP pengunjung terbaca dengan benar.
if (process.env.TRUST_PROXY || process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME
  || process.env.RAILWAY_ENVIRONMENT || process.env.RENDER || DI_CLOUDFLARE) {
  app.set('trust proxy', 1);
}
// Cloudflare selalu HTTPS & memberi IP asli pengunjung lewat header cf-connecting-ip
const koneksiAman = (req) => req.secure || DI_CLOUDFLARE;
const ipKlien = (req) => req.headers['cf-connecting-ip'] || req.ip;

// Pembaca body JSON sederhana (pengganti express.json, yang tidak bisa berjalan di Cloudflare Workers)
function bacaJson(batasByte) {
  const urai = (req, teksBody, next) => {
    if (!teksBody.trim()) { req.body = {}; return next(); }
    try { req.body = JSON.parse(teksBody); } catch {
      return next(Object.assign(new Error('JSON rusak'), { type: 'entity.parse.failed' }));
    }
    next();
  };
  return (req, res, next) => {
    // serverless-http (Netlify) sudah menaruh body mentah di req.body sebagai Buffer
    const mentah = Buffer.isBuffer(req.body) ? req.body : null;
    req.body = {};
    if (!/application\/json/i.test(req.headers['content-type'] || '')) return next();
    if (Number(req.headers['content-length']) > batasByte || (mentah && mentah.length > batasByte)) {
      return gagal(res, 413, 'Data terlalu besar.');
    }
    if (mentah) return urai(req, mentah.toString('utf8'), next);
    const potongan = []; let ukuran = 0, selesai = false;
    req.on('data', (c) => {
      ukuran += c.length;
      if (ukuran > batasByte && !selesai) { selesai = true; gagal(res, 413, 'Data terlalu besar.'); req.destroy?.(); return; }
      potongan.push(Buffer.from(c));
    });
    req.on('end', () => { if (!selesai) { selesai = true; urai(req, Buffer.concat(potongan).toString('utf8'), next); } });
    req.on('error', (err) => { if (!selesai) { selesai = true; next(err); } });
  };
}

// Netlify meneruskan /api/* ke /.netlify/functions/api/* -> kembalikan ke /api/*
app.use((req, res, next) => {
  const awalan = '/.netlify/functions/api';
  if (req.url.startsWith(awalan)) req.url = '/api' + (req.url.slice(awalan.length) || '/');
  next();
});
// Foto bukti bayar (sudah dikecilkan di browser) butuh batas lebih besar dari request biasa
const BATAS_BUKTI = 800 * 1024;
const bacaJsonBiasa = bacaJson(20 * 1024), bacaJsonBukti = bacaJson(BATAS_BUKTI);
const RUTE_BUKTI = /^\/api\/pesanan\/[^/]+\/bukti$/;
app.use((req, res, next) => (RUTE_BUKTI.test(req.path) ? bacaJsonBukti : bacaJsonBiasa)(req, res, next));
// Di Cloudflare, file tampilan (public/) disajikan langsung oleh Cloudflare
if (!DI_CLOUDFLARE) app.use(express.static(path.join(__dirname, 'public')));

// Alamat lama halaman admin -> sekarang menyatu di aplikasi
app.get(['/admin', '/admin.html'], (req, res) => res.redirect('/#admin'));

// ---------------------------------------------------------------- helper
const pad = (n) => String(n).padStart(2, '0');
// Waktu WIB (UTC+7) dihitung manual -> sama di laptop, Netlify, maupun Cloudflare
const wib = (d = new Date()) => new Date(d.getTime() + 7 * 3600 * 1000);
const ymdUtc = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const ymdLokal = () => ymdUtc(wib());
const jamLokal = () => { const d = wib(); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };

function tanggalValid(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  return ymdUtc(new Date(`${s}T00:00:00Z`)) === s; // menolak 2026-02-31 dsb.
}

// Normalisasi nomor HP Indonesia ke format 08xxxxxxxxxx
function normalisasiHp(v) {
  let s = String(v ?? '').replace(/[\s\-().]/g, '');
  if (s.startsWith('+62')) s = '0' + s.slice(3);
  else if (s.startsWith('62')) s = '0' + s.slice(2);
  return /^08\d{7,12}$/.test(s) ? s : null;
}

const teks = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');

function buatKodePesanan() {
  const tgl = ymdLokal().slice(2).replace(/-/g, '');
  return `BC-${tgl}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const gagal = (res, code, pesan) => res.status(code).json({ error: pesan });

function tanganiError(res, err) {
  if (res.headersSent) return;
  if (err instanceof HttpError || err.status === 503) return gagal(res, err.status, err.message);
  if (String(err.message).includes('jadwal_tanggal')) {
    return gagal(res, 409, 'Maaf, jadwal tersebut baru saja dipesan orang lain. Silakan pilih jam lain.');
  }
  console.error(err);
  gagal(res, 500, 'Terjadi kesalahan pada server.');
}

// Pembungkus handler async: error otomatis diteruskan ke tanganiError
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((err) => tanganiError(res, err));

// ------------------------------------------------------------- sesi login
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

function bacaCookie(req, nama) {
  for (const bagian of (req.headers.cookie || '').split(';')) {
    const i = bagian.indexOf('=');
    if (i > 0 && bagian.slice(0, i).trim() === nama) return decodeURIComponent(bagian.slice(i + 1).trim());
  }
  return null;
}

function setCookieSesi(req, res, token, maxAgeDetik) {
  res.append('Set-Cookie',
    `bc_sesi=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeDetik}${koneksiAman(req) ? '; Secure' : ''}`);
}

const isAdminEmail = (email) => ADMIN_EMAILS.includes(String(email).toLowerCase());

function samaPersis(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Membuat sesi login baru (dipanggil di dalam transaksi). Cookie dipasang setelah COMMIT.
async function buatSesi(t, akunId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await t.run(`DELETE FROM sesi WHERE kedaluwarsa <= ${SEKARANG}`);
  await t.run(`INSERT INTO sesi (token_hash, akun_id, kedaluwarsa)
               VALUES (?, ?, datetime('now','+7 hours','+${SESI_HARI} days'))`, hashToken(token), akunId);
  await t.run(`UPDATE akun SET login_terakhir = ${SEKARANG} WHERE id = ?`, akunId);
  return token;
}

// Password di-hash dengan scrypt + salt acak (password asli tidak pernah disimpan)
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
async function cekPassword(pw, tersimpan) {
  const [alg, salt, hash] = String(tersimpan || '').split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const key = await scrypt(pw, Buffer.from(salt, 'base64'), 64);
  const exp = Buffer.from(hash, 'base64');
  return exp.length === key.length && crypto.timingSafeEqual(key, exp);
}

// Batasi percobaan password salah: maks 8x per 15 menit per (IP + email)
const percobaanGagal = new Map();
const BATAS_GAGAL = 8, JEDA_MS = 15 * 60 * 1000;
function terblokir(kunci) {
  const r = percobaanGagal.get(kunci);
  return !!r && r.sampai > Date.now() && r.n >= BATAS_GAGAL;
}
function catatGagal(kunci) {
  const now = Date.now();
  let r = percobaanGagal.get(kunci);
  if (!r || r.sampai <= now) r = { n: 0, sampai: now + JEDA_MS };
  r.n++;
  percobaanGagal.set(kunci, r);
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;

// Setiap request API: siapkan database, lalu cek cookie sesi -> req.akun
app.use('/api', h(async (req, res, next) => {
  await init();
  const token = bacaCookie(req, 'bc_sesi');
  if (token) {
    const akun = await db.get(
      `SELECT a.* FROM sesi s JOIN akun a ON a.id = s.akun_id
        WHERE s.token_hash = ? AND s.kedaluwarsa > ${SEKARANG}`, hashToken(token));
    if (akun) { req.akun = akun; req.isAdmin = isAdminEmail(akun.email); }
  }
  next();
}));

const perluMasuk = (req, res, next) => (req.akun ? next() : gagal(res, 401, 'Silakan masuk terlebih dahulu.'));
const perluAdmin = (req, res, next) => {
  if (!req.akun) return gagal(res, 401, 'Silakan masuk terlebih dahulu.');
  if (!req.isAdmin) return gagal(res, 403, 'Akun ini tidak memiliki akses admin.');
  next();
};

async function dataAkun(req) {
  const a = req.akun;
  const profil = a.pelanggan_id
    ? await db.get('SELECT nama_lengkap, no_hp, instansi, alamat FROM pelanggan WHERE id = ?', a.pelanggan_id)
    : null;
  return { email: a.email, nama: a.nama, foto: a.foto_url, admin: !!req.isAdmin, profil: profil || null };
}

// Validasi data profil / data pemesan
function validasiProfil(b, { alamatWajib }) {
  const data = {
    nama: teks(b.nama_lengkap, 100),
    hp: normalisasiHp(b.no_hp),
    instansi: teks(b.instansi, 100) || null,
    alamat: teks(b.alamat, 255),
  };
  if (data.nama.length < 3) throw new HttpError(400, 'Nama lengkap minimal 3 huruf.');
  if (!data.hp) throw new HttpError(400, 'Nomor HP/WhatsApp tidak valid (contoh: 081234567890).');
  if (alamatWajib && data.alamat.length < 3) throw new HttpError(400, 'Alamat / lokasi wajib diisi.');
  return data;
}

// Menyimpan data pelanggan milik akun (dipanggil di dalam transaksi).
// Jika nomor HP sudah ada sebagai pelanggan tamu, datanya digabungkan ke akun ini
// agar riwayat pesanannya ikut muncul.
async function simpanPelangganAkun(t, akun, d) {
  const pemilikHp = await t.get(
    'SELECT p.id, a.id AS akun_id FROM pelanggan p LEFT JOIN akun a ON a.pelanggan_id = p.id WHERE p.no_hp = ?', d.hp);
  if (pemilikHp?.akun_id && pemilikHp.akun_id !== akun.id) {
    throw new HttpError(409, 'Nomor HP ini sudah terdaftar di akun lain.');
  }

  let pid = akun.pelanggan_id;
  if (pid && pemilikHp && pemilikHp.id !== pid) {
    await t.run('UPDATE pesanan SET pelanggan_id = ? WHERE pelanggan_id = ?', pid, pemilikHp.id);
    await t.run('DELETE FROM pelanggan WHERE id = ?', pemilikHp.id);
  } else if (!pid && pemilikHp) {
    pid = pemilikHp.id;
  }

  if (pid) {
    await t.run(
      `UPDATE pelanggan SET nama_lengkap = ?, no_hp = ?, instansi = ?, alamat = COALESCE(NULLIF(?, ''), alamat),
              diperbarui_pada = ${SEKARANG} WHERE id = ?`, d.nama, d.hp, d.instansi, d.alamat, pid);
  } else {
    pid = (await t.run('INSERT INTO pelanggan (nama_lengkap, no_hp, instansi, alamat) VALUES (?, ?, ?, ?)',
      d.nama, d.hp, d.instansi, d.alamat || null)).lastInsertRowid;
  }
  await t.run('UPDATE akun SET pelanggan_id = ? WHERE id = ?', pid, akun.id);
  akun.pelanggan_id = pid;
  return pid;
}

// Pemesan tanpa akun (tamu): cari pelanggan berdasarkan No. HP atau buat baru.
// Data profil milik akun terdaftar tidak ditimpa oleh pesanan tamu.
async function simpanPelangganTamu(t, d) {
  const ada = await t.get(
    'SELECT p.id, a.id AS akun_id FROM pelanggan p LEFT JOIN akun a ON a.pelanggan_id = p.id WHERE p.no_hp = ?', d.hp);
  if (ada) {
    if (!ada.akun_id) {
      await t.run(`UPDATE pelanggan SET nama_lengkap = ?, instansi = ?, alamat = ?, diperbarui_pada = ${SEKARANG}
                    WHERE id = ?`, d.nama, d.instansi, d.alamat, ada.id);
    }
    return ada.id;
  }
  return (await t.run('INSERT INTO pelanggan (nama_lengkap, no_hp, instansi, alamat) VALUES (?, ?, ?, ?)',
    d.nama, d.hp, d.instansi, d.alamat)).lastInsertRowid;
}

// ------------------------------------------------------- API autentikasi
app.get('/api/config', (req, res) => res.json({ googleClientId: GOOGLE_CLIENT_ID || null }));

// Daftar akun baru dengan email + password
app.post('/api/auth/daftar', h(async (req, res) => {
  const b = req.body || {};
  const nama = teks(b.nama, 100);
  const email = teks(b.email, 254).toLowerCase();
  const password = typeof b.password === 'string' ? b.password : '';
  if (nama.length < 3) return gagal(res, 400, 'Nama minimal 3 huruf.');
  if (!EMAIL_RE.test(email)) return gagal(res, 400, 'Format email tidak valid.');
  if (password.length < 8) return gagal(res, 400, 'Password minimal 8 karakter.');
  if (password.length > 200) return gagal(res, 400, 'Password terlalu panjang.');

  const ada = await db.get('SELECT password_hash FROM akun WHERE email = ?', email);
  if (ada) {
    return gagal(res, 409, ada.password_hash
      ? 'Email ini sudah terdaftar. Silakan masuk.'
      : 'Email ini sudah terdaftar dengan Google. Silakan masuk dengan Google.');
  }

  // Email admin: wajib kode admin agar orang lain tidak bisa mendaftar memakai email admin
  if (isAdminEmail(email)) {
    if (!ADMIN_KODE) return gagal(res, 403, 'Pendaftaran admin belum diatur: isi ADMIN_KODE di pengaturan server.');
    const kunci = `kode|${ipKlien(req)}`;
    if (terblokir(kunci)) return gagal(res, 429, 'Terlalu banyak percobaan kode admin. Coba lagi dalam 15 menit.');
    if (!samaPersis(teks(b.kode_admin, 100), ADMIN_KODE)) {
      if (b.kode_admin) catatGagal(kunci);
      return res.status(403).json({ error: 'Email ini terdaftar sebagai admin. Masukkan kode admin yang benar.', perlu_kode_admin: true });
    }
  }

  const hash = await hashPassword(password);
  let hasil;
  try {
    hasil = await db.transaction(async (t) => {
      const id = (await t.run('INSERT INTO akun (email, nama, password_hash) VALUES (?, ?, ?)', email, nama, hash)).lastInsertRowid;
      return { id, token: await buatSesi(t, id) };
    });
  } catch (err) {
    if (String(err.message).includes('akun.email')) return gagal(res, 409, 'Email ini sudah terdaftar. Silakan masuk.');
    throw err;
  }
  setCookieSesi(req, res, hasil.token, SESI_HARI * 86400);
  req.akun = await db.get('SELECT * FROM akun WHERE id = ?', hasil.id);
  req.isAdmin = isAdminEmail(email);
  res.status(201).json({ ...(await dataAkun(req)), baru: true });
}));

// Masuk dengan email + password
app.post('/api/auth/masuk', h(async (req, res) => {
  const b = req.body || {};
  const email = teks(b.email, 254).toLowerCase();
  const password = typeof b.password === 'string' ? b.password.slice(0, 200) : '';
  if (!email || !password) return gagal(res, 400, 'Email dan password wajib diisi.');

  const kunci = `${ipKlien(req)}|${email}`;
  if (terblokir(kunci)) return gagal(res, 429, 'Terlalu banyak percobaan gagal. Coba lagi dalam 15 menit.');

  const akun = await db.get('SELECT * FROM akun WHERE email = ?', email);
  if (akun && !akun.password_hash) {
    return gagal(res, 400, 'Akun ini terdaftar dengan Google. Silakan masuk dengan Google.');
  }
  if (!akun || !(await cekPassword(password, akun.password_hash))) {
    catatGagal(kunci);
    return gagal(res, 401, 'Email atau password salah.');
  }
  percobaanGagal.delete(kunci);
  const token = await db.transaction((t) => buatSesi(t, akun.id));
  setCookieSesi(req, res, token, SESI_HARI * 86400);
  req.akun = akun;
  req.isAdmin = isAdminEmail(akun.email);
  res.json({ ...(await dataAkun(req)), baru: false });
}));

// Masuk / daftar dengan Google (opsional, aktif jika GOOGLE_CLIENT_ID diisi).
// Jika email Google sama dengan akun email + password yang sudah ada, keduanya digabung.
app.post('/api/auth/google', h(async (req, res) => {
  if (!GOOGLE_CLIENT_ID) return gagal(res, 503, 'Login Google belum diatur di server (GOOGLE_CLIENT_ID kosong).');
  const credential = req.body?.credential;
  if (typeof credential !== 'string' || credential.length > 4096) return gagal(res, 400, 'Data login tidak valid.');

  let p;
  try {
    const ticket = await klienGoogle().verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
    p = ticket.getPayload();
  } catch {
    return gagal(res, 401, 'Verifikasi akun Google gagal. Silakan coba lagi.');
  }
  if (!p?.sub || !p.email || !p.email_verified) return gagal(res, 401, 'Email Google belum terverifikasi.');

  const email = p.email.toLowerCase();
  const nama = teks(p.name, 100) || email.split('@')[0];
  const foto = typeof p.picture === 'string' ? p.picture.slice(0, 500) : null;

  const { id, baru, token } = await db.transaction(async (t) => {
    const bySub = await t.get('SELECT id FROM akun WHERE google_sub = ?', p.sub);
    if (bySub) {
      await t.run('UPDATE akun SET foto_url = ? WHERE id = ?', foto, bySub.id);
      return { id: bySub.id, baru: false, token: await buatSesi(t, bySub.id) };
    }
    const byEmail = await t.get('SELECT id, google_sub FROM akun WHERE email = ?', email);
    if (byEmail) {
      if (byEmail.google_sub) throw new HttpError(409, 'Email ini sudah terhubung dengan akun Google lain.');
      // Google sudah memverifikasi pemilik email -> hubungkan ke akun email + password yang ada
      await t.run('UPDATE akun SET google_sub = ?, foto_url = ? WHERE id = ?', p.sub, foto, byEmail.id);
      return { id: byEmail.id, baru: false, token: await buatSesi(t, byEmail.id) };
    }
    const idBaru = (await t.run('INSERT INTO akun (google_sub, email, nama, foto_url) VALUES (?, ?, ?, ?)',
      p.sub, email, nama, foto)).lastInsertRowid;
    return { id: idBaru, baru: true, token: await buatSesi(t, idBaru) };
  });
  setCookieSesi(req, res, token, SESI_HARI * 86400);
  req.akun = await db.get('SELECT * FROM akun WHERE id = ?', id);
  req.isAdmin = isAdminEmail(email);
  res.json({ ...(await dataAkun(req)), baru });
}));

app.get('/api/auth/me', h(async (req, res) => res.json(req.akun ? await dataAkun(req) : null)));

app.post('/api/auth/logout', h(async (req, res) => {
  const token = bacaCookie(req, 'bc_sesi');
  if (token) await db.run('DELETE FROM sesi WHERE token_hash = ?', hashToken(token));
  setCookieSesi(req, res, '', 0);
  res.json({ ok: true });
}));

// Lengkapi / ubah profil akun
app.put('/api/akun/profil', perluMasuk, h(async (req, res) => {
  const d = validasiProfil(req.body || {}, { alamatWajib: false });
  await db.transaction((t) => simpanPelangganAkun(t, req.akun, d));
  res.json(await dataAkun(req));
}));

// Riwayat pesanan milik akun yang sedang masuk
app.get('/api/akun/pesanan', perluMasuk, h(async (req, res) => {
  if (!req.akun.pelanggan_id) return res.json([]);
  res.json(await db.all(
    `SELECT kode_pesanan, status, status_bayar, jadwal_tanggal, jadwal_jam, lokasi, jumlah_unit, total_harga,
            paket_nama, durasi_bulan, layanan, catatan_admin, dibuat_pada
       FROM v_pesanan_detail WHERE pelanggan_id = ? ORDER BY id DESC`, req.akun.pelanggan_id));
}));

// ------------------------------------------------------------ API publik
app.get('/api/layanan', h(async (req, res) => {
  res.json(await db.all('SELECT id, kode, nama, deskripsi, ikon FROM layanan WHERE aktif = 1 ORDER BY id'));
}));

app.get('/api/paket', h(async (req, res) => {
  res.json(await db.all('SELECT id, nama, durasi_bulan, harga, diskon_persen FROM paket WHERE aktif = 1 ORDER BY durasi_bulan'));
}));

// Jam yang tersedia / sudah terisi pada tanggal tertentu
app.get('/api/jadwal', h(async (req, res) => {
  const { tanggal } = req.query;
  if (!tanggalValid(tanggal)) return gagal(res, 400, 'Format tanggal tidak valid.');
  const terisi = (await db.all("SELECT jadwal_jam FROM pesanan WHERE jadwal_tanggal = ? AND status <> 'dibatalkan'", tanggal))
    .map((r) => r.jadwal_jam);
  res.json({ tanggal, jam: JAM_LAYANAN, terisi });
}));

// Membuat pesanan baru. Sesuai alur wireframe, pemesan tidak wajib masuk;
// jika sudah masuk, pesanan otomatis tercatat di akunnya.
app.post('/api/pesanan', h(async (req, res) => {
  const b = req.body || {};

  // Layanan
  const layananIds = Array.isArray(b.layanan_ids)
    ? [...new Set(b.layanan_ids.map(Number))].filter(Number.isInteger)
    : [];
  if (layananIds.length === 0) throw new HttpError(400, 'Pilih minimal satu layanan.');
  const layanan = await db.all(
    `SELECT id, kode, nama FROM layanan WHERE aktif = 1 AND id IN (${layananIds.map(() => '?').join(',')})`, ...layananIds);
  if (layanan.length !== layananIds.length) throw new HttpError(400, 'Layanan yang dipilih tidak valid.');
  if (layanan.length > 1 && layanan.some((l) => l.kode === 'WIN')) {
    throw new HttpError(400, 'Instalasi Windows dipesan terpisah dan tidak bisa digabung dengan layanan lain.');
  }

  // Paket & jumlah unit
  const paket = await db.get('SELECT * FROM paket WHERE id = ? AND aktif = 1', Number(b.paket_id) || 0);
  if (!paket) throw new HttpError(400, 'Paket tidak valid.');
  if (layanan.some((l) => l.kode === 'WIN') && paket.durasi_bulan !== 1) {
    throw new HttpError(400, 'Instalasi Windows hanya tersedia dengan paket Bulanan (Rp 50.000 / unit).');
  }
  const unit = Number(b.jumlah_unit ?? 1);
  if (!Number.isInteger(unit) || unit < 1 || unit > 100) throw new HttpError(400, 'Jumlah unit harus 1 - 100.');

  // Jadwal
  const { tanggal, jam } = b;
  if (!tanggalValid(tanggal)) throw new HttpError(400, 'Tanggal tidak valid.');
  if (!JAM_LAYANAN.includes(jam)) throw new HttpError(400, 'Jam layanan tidak valid.');
  const hariIni = ymdLokal();
  if (tanggal < hariIni || (tanggal === hariIni && jam <= jamLokal())) {
    throw new HttpError(400, 'Jadwal yang dipilih sudah lewat.');
  }

  // Data pemesan
  const d = validasiProfil(b, { alamatWajib: true });
  const total = paket.harga * unit;

  const pesananId = await db.transaction(async (t) => {
    const pelangganId = req.akun ? await simpanPelangganAkun(t, req.akun, d) : await simpanPelangganTamu(t, d);
    const id = (await t.run(
      `INSERT INTO pesanan (kode_pesanan, pelanggan_id, paket_id, jumlah_unit, harga_satuan, total_harga,
                            jadwal_tanggal, jadwal_jam, lokasi)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      buatKodePesanan(), pelangganId, paket.id, unit, paket.harga, total, tanggal, jam, d.alamat)).lastInsertRowid;
    for (const l of layanan) await t.run('INSERT INTO pesanan_layanan (pesanan_id, layanan_id) VALUES (?, ?)', id, l.id);
    return id;
  });
  res.status(201).json(await db.get('SELECT * FROM v_pesanan_detail WHERE id = ?', pesananId));
}));

// Upload bukti pembayaran QRIS. Pemesan tanpa akun dikenali dari No. HP pemesan,
// karena kode pesanan saja terlalu pendek untuk dijadikan bukti kepemilikan.
app.post('/api/pesanan/:kode/bukti', h(async (req, res) => {
  const b = req.body || {};
  const p = await db.get(
    `SELECT p.id, p.status, p.status_bayar, p.pelanggan_id, pl.no_hp
       FROM pesanan p JOIN pelanggan pl ON pl.id = p.pelanggan_id WHERE p.kode_pesanan = ?`, String(req.params.kode));
  const pemilik = p && ((req.akun && req.akun.pelanggan_id === p.pelanggan_id) || normalisasiHp(b.no_hp) === p.no_hp);
  if (!pemilik) throw new HttpError(404, 'Pesanan tidak ditemukan.');
  if (p.status === 'dibatalkan') throw new HttpError(400, 'Pesanan ini sudah dibatalkan.');
  if (p.status_bayar === 'lunas') throw new HttpError(400, 'Pesanan ini sudah lunas.');
  if (typeof b.gambar !== 'string' || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.gambar)) {
    throw new HttpError(400, 'File bukti harus berupa gambar (JPG/PNG).');
  }
  await db.transaction(async (t) => {
    await t.run(
      `INSERT INTO bukti_bayar (pesanan_id, gambar) VALUES (?, ?)
       ON CONFLICT (pesanan_id) DO UPDATE SET gambar = excluded.gambar, dikirim_pada = ${SEKARANG}`, p.id, b.gambar);
    await t.run(`UPDATE pesanan SET status_bayar = 'menunggu', diperbarui_pada = ${SEKARANG} WHERE id = ?`, p.id);
  });
  res.json({ status_bayar: 'menunggu' });
}));

// ------------------------------------------------------------- API admin
app.get('/api/admin/ringkasan', perluAdmin, h(async (req, res) => {
  const perStatus = Object.fromEntries(STATUS.map((s) => [s, 0]));
  for (const r of await db.all('SELECT status, COUNT(*) AS n FROM pesanan GROUP BY status')) perStatus[r.status] = Number(r.n);
  const { pendapatan } = await db.get(
    "SELECT COALESCE(SUM(total_harga), 0) AS pendapatan FROM pesanan WHERE status IN ('dikonfirmasi','diproses','selesai')");
  const { pelanggan } = await db.get('SELECT COUNT(*) AS pelanggan FROM pelanggan');
  const { akun } = await db.get('SELECT COUNT(*) AS akun FROM akun');
  res.json({ per_status: perStatus, pendapatan: Number(pendapatan), pelanggan: Number(pelanggan), akun: Number(akun) });
}));

app.get('/api/admin/pesanan', perluAdmin, h(async (req, res) => {
  const { status } = req.query;
  res.json(STATUS.includes(status)
    ? await db.all('SELECT * FROM v_pesanan_detail WHERE status = ? ORDER BY jadwal_tanggal, jadwal_jam', status)
    : await db.all('SELECT * FROM v_pesanan_detail ORDER BY id DESC'));
}));

app.patch('/api/admin/pesanan/:id', perluAdmin, h(async (req, res) => {
  const id = Number(req.params.id);
  const { status } = req.body || {};
  if (!Number.isInteger(id)) return gagal(res, 404, 'Pesanan tidak ditemukan.');
  if (!STATUS.includes(status)) return gagal(res, 400, 'Status tidak valid.');
  const catatan = teks(req.body.catatan_admin, 500) || null;
  try {
    const r = await db.run(`UPDATE pesanan SET status = ?, catatan_admin = ?, diperbarui_pada = ${SEKARANG} WHERE id = ?`,
      status, catatan, id);
    if (r.changes === 0) return gagal(res, 404, 'Pesanan tidak ditemukan.');
  } catch (err) {
    if (String(err.message).includes('jadwal_tanggal')) {
      return gagal(res, 409, 'Slot jadwal pesanan ini sudah dipakai pesanan lain, tidak bisa diaktifkan kembali.');
    }
    throw err;
  }
  res.json(await db.get('SELECT * FROM v_pesanan_detail WHERE id = ?', id));
}));

app.get('/api/admin/pesanan/:id/bukti', perluAdmin, h(async (req, res) => {
  const bukti = await db.get('SELECT gambar, dikirim_pada FROM bukti_bayar WHERE pesanan_id = ?', Number(req.params.id) || 0);
  if (!bukti) return gagal(res, 404, 'Bukti pembayaran belum dikirim.');
  res.json(bukti);
}));

// Admin menandai lunas (setelah cek mutasi QRIS / bayar tunai) atau menolak bukti.
// Bukti yang ditolak dihapus supaya pelanggan mengupload ulang.
app.patch('/api/admin/pesanan/:id/bayar', perluAdmin, h(async (req, res) => {
  const id = Number(req.params.id);
  const { status_bayar } = req.body || {};
  if (!STATUS_BAYAR.includes(status_bayar) || status_bayar === 'menunggu') return gagal(res, 400, 'Status pembayaran tidak valid.');
  const ada = await db.transaction(async (t) => {
    const r = await t.run(`UPDATE pesanan SET status_bayar = ?, diperbarui_pada = ${SEKARANG} WHERE id = ?`, status_bayar, id);
    if (status_bayar === 'belum') await t.run('DELETE FROM bukti_bayar WHERE pesanan_id = ?', id);
    return r.changes > 0;
  });
  if (!ada) return gagal(res, 404, 'Pesanan tidak ditemukan.');
  res.json(await db.get('SELECT * FROM v_pesanan_detail WHERE id = ?', id));
}));

// JSON rusak / error lain
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return gagal(res, 400, 'Format data tidak valid.');
  tanganiError(res, err);
});

module.exports = app;

// Dijalankan langsung (`npm start` / Jalankan Aplikasi.bat) -> nyalakan server lokal
if (require.main === module) {
  init().then(() => {
    app.listen(PORT, () => {
      console.log(`BoysClub IT berjalan di http://localhost:${PORT}`);
      console.log(`Database: ${db.jenis}`);
      console.log(`Login: email + password${GOOGLE_CLIENT_ID ? ' & Google' : ' (tombol Google nonaktif, GOOGLE_CLIENT_ID kosong)'}`);
      console.log(ADMIN_EMAILS.length
        ? `Admin: ${ADMIN_EMAILS.join(', ')}`
        : '[!] ADMIN_EMAILS belum diisi di file .env - belum ada akun admin.');
      if (ADMIN_EMAILS.length && !ADMIN_KODE) {
        console.log('[!] ADMIN_KODE belum diisi di file .env - admin belum bisa mendaftar dengan email + password.');
      }
    });
  }).catch((err) => {
    console.error('Gagal menyiapkan database:', err.message);
    process.exit(1);
  });
}
