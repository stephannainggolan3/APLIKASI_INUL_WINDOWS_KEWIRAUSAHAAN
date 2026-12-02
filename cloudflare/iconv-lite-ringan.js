// Pengganti modul iconv-lite khusus Cloudflare Workers (lihat [alias] di wrangler.toml).
// iconv-lite asli gagal dimuat di Workers, padahal aplikasi ini hanya memakai teks UTF-8.
const didukung = (enc) => /^(utf-?8|ascii|latin1|binary|utf-?16le|ucs-?2|base64|hex)$/i.test(String(enc));
const normal = (enc) => String(enc).toLowerCase().replace('utf-8', 'utf8').replace('utf-16le', 'utf16le').replace('ucs-2', 'ucs2');

module.exports = {
  encodingExists: didukung,
  decode: (buf, enc) => Buffer.from(buf).toString(normal(enc)),
  encode: (str, enc) => Buffer.from(String(str), normal(enc)),
  getDecoder: (enc) => {
    const { StringDecoder } = require('string_decoder');
    const d = new StringDecoder(normal(enc));
    return { write: (b) => d.write(b), end: () => d.end() };
  },
  getEncoder: (enc) => ({ write: (s) => Buffer.from(String(s), normal(enc)), end: () => undefined }),
};
