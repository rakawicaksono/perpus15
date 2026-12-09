'use strict';
/**
 * server.js — Local development server for the library application.
 * Jalankan:  node server.js   (atau: npm start)
 */
process.env.TZ = process.env.TZ || 'Asia/Jakarta';

// Pastikan versi Node.js cukup baru (node:sqlite bawaan sejak 22.13)
{
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 13)) {
    console.error(`\n✖ Node.js kamu v${process.versions.node}. Aplikasi ini butuh Node.js 22.13 atau lebih baru.\n  Unduh di https://nodejs.org (pilih versi LTS), lalu jalankan lagi.\n`);
    process.exit(1);
  }
}

// sembunyikan peringatan 'ExperimentalWarning: SQLite' agar konsol bersih
const _emit = process.emitWarning;
process.emitWarning = (w, ...a) => (String(w && w.message || w).includes('SQLite') ? undefined : _emit.call(process, w, ...a));

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { db, tx: txLocal, seedIfEmpty, ts, tgl, parseTs, addDays, hashPassword, verifyPassword, DB_PATH } = require('./db');

// ===================== aturan perpustakaan =====================
const MASA_PINJAM_HARI = 7;
const TARIF_DENDA_PER_HARI = 10000;
const MAKS_PINJAM = 3;
const MAKS_RESERVASI = 2;
const HARI_TAHAN_RESERVASI = 2;
const MAKS_USULAN_MENUNGGU = 3;
const MAKS_PERPANJANG = 1;
const HARI_PERPANJANG = 7;
const SESI_JAM = 12;
const DAY = 86400000;

const ROLES = ['admin', 'guru', 'siswa', 'kepala-sekolah'];
const PUBLIC_DIR = path.join(__dirname, 'public');

// ===================== helper umum =====================
class HttpError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const bad = (msg, code = 400) => new HttpError(code, msg);
const all = (sql, ...params) => db.prepare(sql).all(...params);
const get = (sql, ...params) => db.prepare(sql).get(...params);
const run = (sql, ...params) => db.prepare(sql).run(...params);
const tx = txLocal;
const str = (v) => (v == null ? '' : String(v)).trim();
const int = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : 0; };
const len = (s) => [...String(s)].length;
const rp = (n) => 'Rp' + Number(n || 0).toLocaleString('id-ID');
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const dateDiff = (a, b) => Math.round((startOfDay(a) - startOfDay(b)) / DAY); // seperti DATEDIFF MySQL

function passwordValid(pw) { const n = len(pw); return n >= 6 && n <= 10; }

// ---------- sesi / autentikasi ----------
async function buatSesi(idPengguna) {
  const token = crypto.randomBytes(24).toString('hex');
  const now = new Date();
  (await run('INSERT INTO sesi (token, id_pengguna, dibuat_pada, kedaluwarsa) VALUES (?,?,?,?)',
    token, idPengguna, ts(now), ts(new Date(now.getTime() + SESI_JAM * 3600000))));
  return token;
}
async function authUser(req) {
  const m = /^Bearer\s+([a-f0-9]+)$/i.exec(req.headers.authorization || '');
  if (!m) return null;
  return (await get(`SELECT p.* FROM sesi s JOIN pengguna p ON p.id = s.id_pengguna
              WHERE s.token = ? AND s.kedaluwarsa > ?`, m[1], ts())) || null;
}
function need(user, roles) {
  if (!user) throw bad('Sesi login tidak ditemukan atau sudah berakhir. Silakan login ulang.', 401);
  if (roles && !roles.includes(user.role)) throw bad('Kamu tidak memiliki akses untuk aksi ini.', 403);
  return user;
}
const isStaff = (u) => u && (u.role === 'admin' || u.role === 'kepala-sekolah');
const isMember = (u) => u && (u.role === 'siswa' || u.role === 'guru');
const publicUser = (u) => { const { password, ...rest } = u; return rest; };

// ---------- reservasi: tahan buku untuk antrean & kedaluwarsa ----------
async function refreshReservasi() {
  const now = ts();
  (await run(`UPDATE reservasi SET status='kadaluarsa' WHERE status='siap' AND batas_ambil IS NOT NULL AND batas_ambil < ?`, now));
  for (const { id_buku } of (await all(`SELECT DISTINCT id_buku FROM reservasi WHERE status='menunggu'`))) {
    const stok = (await get('SELECT stok FROM buku WHERE id = ?', id_buku))?.stok ?? 0;
    const siap = (await get(`SELECT COUNT(*) AS n FROM reservasi WHERE id_buku = ? AND status = 'siap'`, id_buku)).n;
    const bebas = stok - siap;
    if (bebas <= 0) continue;
    const antre = (await all(`SELECT id FROM reservasi WHERE id_buku = ? AND status='menunggu'
                       ORDER BY waktu_reservasi ASC, id ASC LIMIT ?`, id_buku, bebas));
    for (const r of antre) {
      (await run(`UPDATE reservasi SET status='siap', batas_ambil=? WHERE id=?`, ts(addDays(new Date(), HARI_TAHAN_RESERVASI)), r.id));
    }
  }
}

// ===================== ROUTES =====================
const routes = {};

// ---------- buku ----------
routes.buku = async ({ method, body, user, q }) => {
  if (method === 'GET') {
    const data = (await all(`
      SELECT b.*, COALESCE(r.rata, 0) AS rating_rata, COALESCE(r.jml, 0) AS rating_jumlah, COALESCE(t.jml, 0) AS dipinjam_total
      FROM buku b
      LEFT JOIN (SELECT id_buku, ROUND(AVG(rating), 1) AS rata, COUNT(*) AS jml FROM ulasan GROUP BY id_buku) r ON r.id_buku = b.id
      LEFT JOIN (SELECT id_buku, COUNT(*) AS jml FROM riwayat_transaksi WHERE tipe = 'pinjam' GROUP BY id_buku) t ON t.id_buku = b.id
      ORDER BY b.id ASC`));
    return { success: true, data };
  }
  need(user, ['admin']);
  if (method === 'POST' || method === 'PUT') {
    const judul = str(body.judul), pengarang = str(body.pengarang), kategori = str(body.kategori);
    const stok = int(body.stok), tahun = body.tahun ? int(body.tahun) : null;
    const isbn = str(body.isbn) || null;
    if (!judul) throw bad('Judul buku wajib diisi.');
    if (!pengarang || !kategori || stok < 0) throw bad('Data buku tidak lengkap/valid.');
    if (method === 'POST') {
      const r = (await run(`INSERT INTO buku (judul, pengarang, kategori, stok, cover, penerbit, tahun, isbn, created_at)
                     VALUES (?,?,?,?,?,?,?,?,?)`, judul, pengarang, kategori, stok, str(body.cover), str(body.penerbit), tahun, isbn, ts()));
      (await refreshReservasi());
      return { success: true, message: 'Buku ditambahkan', id: Number(r.lastInsertRowid) };
    }
    const id = int(body.id);
    if (!id) throw bad('ID buku tidak ditemukan.');
    (await run(`UPDATE buku SET judul=?, pengarang=?, kategori=?, stok=?, cover=?, penerbit=?, tahun=?, isbn=? WHERE id=?`,
      judul, pengarang, kategori, stok, str(body.cover), str(body.penerbit), tahun, isbn, id));
    (await refreshReservasi());
    return { success: true, message: 'Buku diperbarui' };
  }
  if (method === 'DELETE') {
    const id = int(body.id || q.get('id'));
    if (!id) throw bad('ID buku tidak ditemukan.');
    (await run('DELETE FROM buku WHERE id = ?', id));
    return { success: true, message: 'Buku dihapus' };
  }
  throw bad('Method tidak didukung', 405);
};

// ---------- kategori ----------
routes.kategori = async ({ method, body, user, q }) => {
  if (method === 'GET') return { success: true, data: (await all('SELECT * FROM kategori ORDER BY nama_kategori ASC')) };
  need(user, ['admin']);
  if (method === 'POST' || method === 'PUT') {
    const nama = str(body.nama_kategori), ket = str(body.keterangan) || null;
    if (!nama) throw bad('Nama kategori wajib diisi.');
    if (method === 'POST') {
      if ((await get('SELECT id FROM kategori WHERE nama_kategori = ?', nama))) throw bad('Kategori sudah ada.', 409);
      const r = (await run('INSERT INTO kategori (nama_kategori, keterangan, created_at) VALUES (?,?,?)', nama, ket, ts()));
      return { success: true, message: 'Kategori ditambahkan', id: Number(r.lastInsertRowid) };
    }
    const id = int(body.id);
    if (!id) throw bad('ID kategori tidak ditemukan.');
    if ((await get('SELECT id FROM kategori WHERE nama_kategori = ? AND id != ?', nama, id))) throw bad('Nama kategori sudah dipakai kategori lain.', 409);
    const lama = (await get('SELECT nama_kategori FROM kategori WHERE id = ?', id))?.nama_kategori;
    (await tx(async () => {
      (await run('UPDATE kategori SET nama_kategori=?, keterangan=? WHERE id=?', nama, ket, id));
      if (lama && lama !== nama) (await run('UPDATE buku SET kategori=? WHERE kategori=?', nama, lama));
    }));
    return { success: true, message: 'Kategori diperbarui' };
  }
  if (method === 'DELETE') {
    const id = int(body.id || q.get('id'));
    if (!id) throw bad('ID kategori tidak ditemukan.');
    const nama = (await get('SELECT nama_kategori FROM kategori WHERE id = ?', id))?.nama_kategori;
    if (nama && (await get('SELECT COUNT(*) AS n FROM buku WHERE kategori = ?', nama)).n > 0) {
      throw bad('Kategori masih dipakai oleh buku, tidak bisa dihapus.', 409);
    }
    (await run('DELETE FROM kategori WHERE id = ?', id));
    return { success: true, message: 'Kategori dihapus' };
  }
  throw bad('Method tidak didukung', 405);
};

// ---------- pengguna ----------
async function pinjamanAktifMap(idPengguna = null) {
  const map = new Map();
  const rows = idPengguna == null
    ? (await all(`SELECT id_pengguna, id_buku, waktu_jatuh_tempo FROM riwayat_transaksi WHERE tipe='pinjam' AND status='dipinjam'`))
    : (await all(`SELECT id_pengguna, id_buku, waktu_jatuh_tempo FROM riwayat_transaksi WHERE tipe='pinjam' AND status='dipinjam' AND id_pengguna=?`, idPengguna));
  for (const r of rows) {
    if (!map.has(r.id_pengguna)) map.set(r.id_pengguna, []);
    map.get(r.id_pengguna).push(r);
  }
  return map;
}
routes.pengguna = async ({ method, body, user, q }) => {
  const action = q.get('action') || '';

  if (method === 'GET') {
    need(user);
    const staff = isStaff(user);
    const loans = (await pinjamanAktifMap(staff ? null : user.id));
    const members = staff
      ? (await all('SELECT id, nis, nama, role FROM pengguna ORDER BY id ASC'))
      : (await all('SELECT id, nis, nama, role FROM pengguna WHERE id = ?', user.id));
    const data = members.map((u) => {
      const rows = loans.get(u.id) || [];
      return { ...u, borrowed: rows.map((r) => r.id_buku), jatuh_tempo: Object.fromEntries(rows.map((r) => [r.id_buku, r.waktu_jatuh_tempo])) };
    });
    return { success: true, data };
  }

  if (method === 'POST' && action === 'login') {
    const nis = str(body.nis), password = str(body.password);
    const u = (await get('SELECT * FROM pengguna WHERE nis = ?', nis));
    if (!u) throw bad('NIS/NUPTK tidak ditemukan.', 401);
    if (u.role === 'admin') {
      if (!verifyPassword(password, u.password)) throw bad('Username atau password salah.', 401);
    } else if (u.password && !verifyPassword(password, u.password)) {
      throw bad('Password salah.', 401);
    }
    const rows = (await pinjamanAktifMap(u.id)).get(u.id) || [];
    return {
      success: true,
      data: { ...publicUser(u), borrowed: rows.map((r) => r.id_buku), token: (await buatSesi(u.id)) }
    };
  }

  if (method === 'POST' && action === 'logout') {
    const m = /^Bearer\s+([a-f0-9]+)$/i.exec(body.__auth || '');
    if (m) (await run('DELETE FROM sesi WHERE token = ?', m[1]));
    return { success: true };
  }

  if (method === 'POST') { // registrasi
    const nis = str(body.nis), nama = str(body.nama), password = str(body.password);
    const role = str(body.role) || 'siswa';
    if (!ROLES.includes(role)) throw bad('Role tidak valid.');
    // pendaftaran publik hanya untuk siswa/guru; akun petugas dibuat oleh admin
    if (role !== 'siswa' && role !== 'guru') need(user, ['admin']);
    if (!nis || !nama || (role === 'admin' && !password)) throw bad('Data registrasi tidak lengkap.');
    if (password && !passwordValid(password)) throw bad('Password harus 6-10 karakter.');
    if ((await get('SELECT id FROM pengguna WHERE nis = ?', nis))) throw bad('NIS sudah terdaftar.', 409);
    const r = (await run('INSERT INTO pengguna (nis, nama, password, role, created_at) VALUES (?,?,?,?,?)', nis, nama, hashPassword(password), role, ts()));
    return { success: true, message: 'Registrasi berhasil', id: Number(r.lastInsertRowid) };
  }

  if (method === 'PUT') {
    if (body.id !== undefined) { // edit lengkap oleh admin
      need(user, ['admin']);
      const id = int(body.id);
      if (!id) throw bad('ID anggota tidak ditemukan.');
      const nis = str(body.nis), nama = str(body.nama), role = str(body.role);
      if (!nis || !nama || !ROLES.includes(role)) throw bad('Data anggota tidak lengkap/valid.');
      const pw = str(body.password);
      if (pw && !passwordValid(pw)) throw bad('Password harus 6-10 karakter.');
      if ((await get('SELECT id FROM pengguna WHERE nis = ? AND id != ?', nis, id))) throw bad('NIS/Username sudah dipakai anggota lain.', 409);
      if (!(await get('SELECT id FROM pengguna WHERE id = ?', id))) throw bad('Anggota tidak ditemukan.', 404);
      if (pw) (await run('UPDATE pengguna SET nis=?, nama=?, role=?, password=? WHERE id=?', nis, nama, role, hashPassword(pw), id));
      else (await run('UPDATE pengguna SET nis=?, nama=?, role=? WHERE id=?', nis, nama, role, id));
      return { success: true, message: 'Data anggota diperbarui' };
    }
    const nis = str(body.nis);
    if (!nis) throw bad('NIS tidak ditemukan.');
    const akun = (await get('SELECT * FROM pengguna WHERE nis = ?', nis));
    if (body.password !== undefined) { // lupa password: identitas diverifikasi lewat nama lengkap
      if (!akun) throw bad('Data anggota tidak ditemukan.', 404);
      if (str(body.verifikasi_nama).toLowerCase() !== akun.nama.toLowerCase()) throw bad('Data tidak cocok.', 403);
      if (!passwordValid(str(body.password))) throw bad('Password harus 6-10 karakter.');
      (await run('UPDATE pengguna SET password=? WHERE nis=?', hashPassword(str(body.password)), nis));
    }
    if (body.nama !== undefined) { // ubah nama: hanya pemilik akun atau admin
      need(user);
      if (user.role !== 'admin' && user.nis !== nis) throw bad('Kamu hanya bisa mengubah profilmu sendiri.', 403);
      if (!str(body.nama)) throw bad('Nama tidak boleh kosong.');
      (await run('UPDATE pengguna SET nama=? WHERE nis=?', str(body.nama), nis));
    }
    return { success: true, message: 'Data pengguna diperbarui' };
  }

  if (method === 'DELETE') {
    need(user, ['admin']);
    const nis = str(body.nis || q.get('nis'));
    if (!nis) throw bad('NIS tidak ditemukan.');
    const aktif = (await get(`SELECT COUNT(*) AS n FROM riwayat_transaksi rt JOIN pengguna u ON u.id = rt.id_pengguna
                       WHERE u.nis = ? AND rt.tipe='pinjam' AND rt.status='dipinjam'`, nis)).n;
    if (aktif > 0) throw bad('Anggota masih memiliki buku yang sedang dipinjam, tidak dapat dihapus.', 409);
    (await run('DELETE FROM pengguna WHERE nis = ?', nis));
    return { success: true, message: 'Anggota dihapus' };
  }
  throw bad('Method tidak didukung', 405);
};

// ---------- transaksi ----------
routes.transaksi = async ({ method, body, user, q }) => {
  const action = q.get('action') || '';

  if (method === 'GET' && action === 'riwayat') {
    need(user);
    const filter = isStaff(user) ? '' : 'WHERE rt.id_pengguna = ?';
    const params = isStaff(user) ? [] : [user.id];
    return { success: true, data: (await all(`
      SELECT rt.*, u.nama, u.nis, u.role, b.judul AS judul_buku
      FROM riwayat_transaksi rt JOIN pengguna u ON u.id = rt.id_pengguna JOIN buku b ON b.id = rt.id_buku
      ${filter} ORDER BY rt.waktu DESC, rt.id DESC`, ...params)) };
  }
  if (method === 'GET' && action === 'pengembalian') {
    need(user);
    const filter = isStaff(user) ? '' : 'AND rt.id_pengguna = ?';
    const params = isStaff(user) ? [] : [user.id];
    return { success: true, data: (await all(`
      SELECT rt.*, b.judul AS judul_buku, u.nama, u.nis
      FROM riwayat_transaksi rt JOIN buku b ON b.id = rt.id_buku JOIN pengguna u ON u.id = rt.id_pengguna
      WHERE rt.tipe = 'kembali' ${filter} ORDER BY rt.waktu DESC, rt.id DESC`, ...params)) };
  }
  if (method === 'GET' && action === 'notif_terlambat') {
    need(user);
    const nis = user.role === 'admin' ? str(q.get('nis')) : user.nis;
    const now = new Date();
    let sql = `SELECT rt.id, rt.id_pengguna, u.nama, u.nis, u.role, rt.id_buku, b.judul AS judul_buku,
                      rt.waktu AS waktu_pinjam, rt.waktu_jatuh_tempo
               FROM riwayat_transaksi rt JOIN pengguna u ON u.id = rt.id_pengguna JOIN buku b ON b.id = rt.id_buku
               WHERE rt.tipe='pinjam' AND rt.status='dipinjam' AND rt.waktu_jatuh_tempo < ?`;
    const params = [ts(now)];
    if (nis) { sql += ' AND u.nis = ?'; params.push(nis); }
    sql += ' ORDER BY rt.waktu_jatuh_tempo ASC';
    const data = (await all(sql, ...params)).map((r) => {
      const hari = dateDiff(now, parseTs(r.waktu_jatuh_tempo));
      const denda = hari * TARIF_DENDA_PER_HARI;
      return {
        id_transaksi: r.id, nama: r.nama, nis: r.nis, role: r.role, judul_buku: r.judul_buku,
        waktu_pinjam: r.waktu_pinjam, waktu_jatuh_tempo: r.waktu_jatuh_tempo,
        hari_terlambat: hari, estimasi_denda: denda,
        pesan: `Buku "${r.judul_buku}" atas nama ${r.nama} sudah terlambat dikembalikan ${hari} hari. Estimasi denda: ${rp(denda)}.`
      };
    });
    return { success: true, total: data.length, data };
  }
  if (method === 'GET' && action === 'notif_baru') {
    need(user);
    const since = int(q.get('since_id')), nis = str(q.get('nis'));
    const lastId = (await get('SELECT COALESCE(MAX(id), 0) AS m FROM riwayat_transaksi')).m;
    if (since <= 0) return { success: true, last_id: lastId, data: [] };
    let sql = `SELECT rt.id, rt.tipe, rt.waktu, rt.waktu_jatuh_tempo, rt.kondisi_buku, rt.denda, u.nama, u.nis, b.judul AS judul_buku
               FROM riwayat_transaksi rt JOIN pengguna u ON u.id = rt.id_pengguna JOIN buku b ON b.id = rt.id_buku
               WHERE rt.id > ?`;
    const params = [since];
    const filterNis = user.role === 'admin' ? nis : user.nis;
    if (filterNis) { sql += ' AND u.nis = ?'; params.push(filterNis); }
    sql += ' ORDER BY rt.id ASC LIMIT 20';
    return { success: true, last_id: lastId, data: (await all(sql, ...params)) };
  }

  if (method !== 'POST') throw bad('Request tidak dikenali', 400);

  // proses pinjam / kembali (dilakukan petugas saat memindai QR)
  need(user, ['admin']);
  const nis = str(body.nis), idBuku = int(body.id_buku), tipe = str(body.tipe);
  if (!nis || !idBuku || !['pinjam', 'kembali'].includes(tipe)) throw bad('Data transaksi tidak valid.');
  const u = (await get('SELECT * FROM pengguna WHERE nis = ?', nis));
  if (!u) throw bad('Pengguna tidak ditemukan.', 404);
  if (!isMember(u)) throw bad('Transaksi hanya untuk siswa dan guru.');
  const b = (await get('SELECT * FROM buku WHERE id = ?', idBuku));
  if (!b) throw bad('Buku tidak ditemukan.', 404);

  return (await tx(async () => {
    if (tipe === 'pinjam') {
      const aktif = (await get(`SELECT COUNT(*) AS n FROM riwayat_transaksi WHERE id_pengguna=? AND status='dipinjam' AND tipe='pinjam'`, u.id)).n;
      if (aktif >= MAKS_PINJAM) throw bad(`Anggota sudah meminjam maksimal ${MAKS_PINJAM} buku.`);
      if (b.stok < 1) throw bad('Stok buku tidak tersedia.');
      (await refreshReservasi());
      const siapLain = (await get(`SELECT COUNT(*) AS n FROM reservasi WHERE id_buku=? AND status='siap' AND id_pengguna <> ?`, idBuku, u.id)).n;
      if (b.stok - siapLain < 1) throw bad('Buku ini sedang ditahan untuk anggota lain yang sudah memesannya.');
      const tempo = ts(addDays(new Date(), MASA_PINJAM_HARI));
      (await run(`INSERT INTO riwayat_transaksi (id_pengguna, id_buku, tipe, status, waktu, waktu_jatuh_tempo) VALUES (?,?, 'pinjam','dipinjam',?,?)`,
        u.id, idBuku, ts(), tempo));
      (await run('UPDATE buku SET stok = stok - 1 WHERE id = ?', idBuku));
      (await run(`UPDATE reservasi SET status='diambil' WHERE id_pengguna=? AND id_buku=? AND status IN ('menunggu','siap')`, u.id, idBuku));
      return { success: true, message: 'Peminjaman berhasil', waktu_jatuh_tempo: tempo };
    }
    const pinjam = (await get(`SELECT * FROM riwayat_transaksi WHERE id_pengguna=? AND id_buku=? AND tipe='pinjam' AND status='dipinjam'
                        ORDER BY waktu DESC, id DESC LIMIT 1`, u.id, idBuku));
    if (!pinjam) throw bad('Data peminjaman tidak ditemukan.');
    const now = new Date();
    const kondisi = ['baik', 'rusak', 'hilang'].includes(body.kondisi_buku) ? body.kondisi_buku : 'baik';
    (await run(`UPDATE riwayat_transaksi SET status='dikembalikan', waktu_kembali=? WHERE id=?`, ts(now), pinjam.id));
    if (kondisi !== 'hilang') (await run('UPDATE buku SET stok = stok + 1 WHERE id = ?', idBuku)); // buku hilang tidak kembali ke rak
    let hari = 0;
    if (pinjam.waktu_jatuh_tempo) {
      const tempo = parseTs(pinjam.waktu_jatuh_tempo);
      if (now > tempo) hari = Math.floor((now - tempo) / DAY);
    }
    const dendaTelat = hari * TARIF_DENDA_PER_HARI;
    const dendaRusak = Math.max(0, int(body.denda_kerusakan));
    const total = dendaTelat + dendaRusak;
    (await run(`INSERT INTO riwayat_transaksi (id_pengguna, id_buku, tipe, status, kondisi_buku, denda, waktu) VALUES (?,?, 'kembali','dikembalikan',?,?,?)`,
      u.id, idBuku, kondisi, total, ts(now)));
    (await refreshReservasi());
    return { success: true, message: 'Pengembalian berhasil', hari_terlambat: hari, denda_terlambat: dendaTelat, denda_kerusakan: dendaRusak, total_denda: total };
  }));
};

// ---------- laporan ke kepala sekolah ----------
routes.laporan = async ({ method, body, user, q }) => {
  if (method === 'GET') {
    need(user, ['admin', 'kepala-sekolah']);
    const penerima = int(q.get('id_penerima')), pengirim = int(q.get('id_pengirim'));
    let data;
    if (penerima) {
      data = (await all(`SELECT l.*, p.nama AS nama_pengirim FROM laporan l JOIN pengguna p ON p.id = l.id_pengirim
                  WHERE l.id_penerima = ? ORDER BY l.dikirim_pada DESC, l.id DESC`, penerima));
    } else if (pengirim) {
      data = (await all(`SELECT l.*, p.nama AS nama_penerima FROM laporan l JOIN pengguna p ON p.id = l.id_penerima
                  WHERE l.id_pengirim = ? ORDER BY l.dikirim_pada DESC, l.id DESC`, pengirim));
    } else data = (await all('SELECT * FROM laporan ORDER BY dikirim_pada DESC, id DESC'));
    return { success: true, data };
  }
  if (method === 'POST') {
    need(user, ['admin']);
    const idPenerima = int(body.id_penerima);
    const judul = str(body.judul) || 'Laporan Ringkasan Perpustakaan';
    const penerima = (await get('SELECT role FROM pengguna WHERE id = ?', idPenerima));
    if (!penerima || penerima.role !== 'kepala-sekolah') throw bad('Penerima laporan harus Kepala Sekolah.', 403);
    const totalBuku = (await get('SELECT COALESCE(SUM(stok),0) AS t FROM buku')).t;
    const totalAnggota = (await get(`SELECT COUNT(*) AS t FROM pengguna WHERE role != 'admin'`)).t;
    const totalDipinjam = (await get(`SELECT COUNT(*) AS t FROM riwayat_transaksi WHERE tipe='pinjam' AND status='dipinjam'`)).t;
    const totalTerlambat = (await get(`SELECT COUNT(*) AS t FROM riwayat_transaksi WHERE tipe='pinjam' AND status='dipinjam'
                                AND waktu_jatuh_tempo IS NOT NULL AND waktu_jatuh_tempo < ?`, ts())).t;
    const r = (await run(`INSERT INTO laporan (id_pengirim, id_penerima, judul, isi, total_buku, total_anggota, total_dipinjam, total_terlambat, dikirim_pada)
                   VALUES (?,?,?,?,?,?,?,?,?)`, user.id, idPenerima, judul, str(body.isi), totalBuku, totalAnggota, totalDipinjam, totalTerlambat, ts()));
    return { success: true, message: 'Laporan berhasil dikirim ke Kepala Sekolah', id: Number(r.lastInsertRowid) };
  }
  if (method === 'PUT') {
    need(user, ['admin', 'kepala-sekolah']);
    const id = int(body.id);
    if (!id) throw bad('ID laporan tidak ditemukan.');
    (await run('UPDATE laporan SET dibaca = 1 WHERE id = ?', id));
    return { success: true, message: 'Laporan ditandai sudah dibaca' };
  }
  if (method === 'DELETE') {
    need(user, ['admin']);
    const id = int(body.id || q.get('id'));
    if (!id) throw bad('ID laporan tidak ditemukan.');
    (await run('DELETE FROM laporan WHERE id = ?', id));
    return { success: true, message: 'Laporan dihapus' };
  }
  throw bad('Method tidak didukung', 405);
};

// ---------- kunjungan (buku tamu digital) ----------
const KEPERLUAN = ['membaca', 'meminjam', 'mengembalikan', 'belajar', 'lainnya'];
routes.kunjungan = async ({ method, body, user }) => {
  need(user);
  const now = new Date(), hariIni = tgl(now);
  if (method === 'GET') {
    if (isStaff(user)) {
      const data = (await all(`SELECT k.id, k.keperluan, k.waktu, u.nama, u.nis, u.role
                        FROM kunjungan k JOIN pengguna u ON u.id = k.id_pengguna ORDER BY k.waktu DESC LIMIT 100`));
      const senin = startOfDay(now); senin.setDate(senin.getDate() - ((senin.getDay() + 6) % 7));
      const ringkasan = {
        hari_ini: (await get('SELECT COUNT(*) AS n FROM kunjungan WHERE substr(waktu,1,10) = ?', hariIni)).n,
        minggu_ini: (await get('SELECT COUNT(*) AS n FROM kunjungan WHERE substr(waktu,1,10) >= ?', tgl(senin))).n,
        bulan_ini: (await get('SELECT COUNT(*) AS n FROM kunjungan WHERE substr(waktu,1,7) = ?', hariIni.slice(0, 7))).n,
        total: (await get('SELECT COUNT(*) AS n FROM kunjungan')).n
      };
      return { success: true, data, ringkasan };
    }
    const data = (await all('SELECT id, keperluan, waktu FROM kunjungan WHERE id_pengguna = ? ORDER BY waktu DESC LIMIT 30', user.id));
    return {
      success: true, data, ringkasan: {
        total: (await get('SELECT COUNT(*) AS n FROM kunjungan WHERE id_pengguna = ?', user.id)).n,
        sudah_hari_ini: (await get('SELECT COUNT(*) AS n FROM kunjungan WHERE id_pengguna = ? AND substr(waktu,1,10) = ?', user.id, hariIni)).n > 0
      }
    };
  }
  if (method === 'POST') {
    const keperluan = KEPERLUAN.includes(body.keperluan) ? body.keperluan : 'membaca';
    let target = user;
    if (body.nis_target) {
      need(user, ['admin']);
      target = (await get('SELECT * FROM pengguna WHERE nis = ?', str(body.nis_target)));
      if (!target) throw bad('Anggota tidak ditemukan.', 404);
    }
    if (!isMember(target)) throw bad('Check-in kunjungan hanya untuk siswa dan guru.');
    if ((await get('SELECT COUNT(*) AS n FROM kunjungan WHERE id_pengguna = ? AND substr(waktu,1,10) = ?', target.id, hariIni)).n > 0) {
      throw bad(`${target.nama} sudah tercatat berkunjung hari ini.`);
    }
    (await run('INSERT INTO kunjungan (id_pengguna, keperluan, waktu) VALUES (?,?,?)', target.id, keperluan, ts(now)));
    return { success: true, message: `Kunjungan ${target.nama} berhasil dicatat. Selamat membaca!` };
  }
  throw bad('Metode tidak didukung.', 405);
};

// ---------- reservasi ----------
routes.reservasi = async ({ method, body, user }) => {
  need(user);
  if (method === 'GET') {
    (await refreshReservasi());
    const sql = `
      SELECT r.id, r.id_buku, r.status, r.waktu_reservasi, r.batas_ambil, b.judul, b.pengarang, b.cover, b.stok, u.nama, u.nis,
        CASE WHEN r.status = 'menunggu' THEN
          (SELECT COUNT(*) FROM reservasi x WHERE x.id_buku = r.id_buku AND x.status = 'menunggu'
             AND (x.waktu_reservasi < r.waktu_reservasi OR (x.waktu_reservasi = r.waktu_reservasi AND x.id <= r.id)))
        ELSE NULL END AS antrean
      FROM reservasi r JOIN buku b ON b.id = r.id_buku JOIN pengguna u ON u.id = r.id_pengguna`;
    const urut = `ORDER BY CASE r.status WHEN 'siap' THEN 1 WHEN 'menunggu' THEN 2 WHEN 'diambil' THEN 3 WHEN 'kadaluarsa' THEN 4 ELSE 5 END, r.waktu_reservasi DESC`;
    const data = isStaff(user) ? (await all(`${sql} ${urut} LIMIT 100`)) : (await all(`${sql} WHERE r.id_pengguna = ? ${urut} LIMIT 50`, user.id));
    return { success: true, data, aturan: { maks_aktif: MAKS_RESERVASI, hari_tahan: HARI_TAHAN_RESERVASI } };
  }
  if (method === 'POST') {
    need(user, ['siswa', 'guru']);
    const idBuku = int(body.id_buku);
    const buku = (await get('SELECT id, judul, stok FROM buku WHERE id = ?', idBuku));
    if (!buku) throw bad('Buku tidak ditemukan.', 404);
    (await refreshReservasi());
    if (buku.stok > 0 && (await get(`SELECT COUNT(*) AS n FROM reservasi WHERE id_buku=? AND status IN ('siap','menunggu')`, idBuku)).n === 0) {
      throw bad('Buku ini masih tersedia, kamu bisa langsung meminjam lewat QR.');
    }
    if ((await get(`SELECT COUNT(*) AS n FROM reservasi WHERE id_pengguna=? AND id_buku=? AND status IN ('menunggu','siap')`, user.id, idBuku)).n > 0) throw bad('Kamu sudah memesan buku ini.');
    if ((await get(`SELECT COUNT(*) AS n FROM riwayat_transaksi WHERE id_pengguna=? AND id_buku=? AND tipe='pinjam' AND status='dipinjam'`, user.id, idBuku)).n > 0) throw bad('Buku ini sedang kamu pinjam.');
    if ((await get(`SELECT COUNT(*) AS n FROM reservasi WHERE id_pengguna=? AND status IN ('menunggu','siap')`, user.id)).n >= MAKS_RESERVASI) throw bad(`Reservasi aktif maksimal ${MAKS_RESERVASI} buku.`);
    (await run('INSERT INTO reservasi (id_pengguna, id_buku, waktu_reservasi) VALUES (?,?,?)', user.id, idBuku, ts()));
    (await refreshReservasi());
    return { success: true, message: `Reservasi "${buku.judul}" berhasil. Kamu akan diberi tahu saat buku siap diambil.` };
  }
  if (method === 'PUT') {
    const id = int(body.id), aksi = str(body.aksi);
    const rsv = (await get('SELECT * FROM reservasi WHERE id = ?', id));
    if (!rsv) throw bad('Reservasi tidak ditemukan.', 404);
    if (!['menunggu', 'siap'].includes(rsv.status)) throw bad('Reservasi ini sudah tidak aktif.');
    if (aksi === 'batal') {
      if (user.role !== 'admin' && rsv.id_pengguna !== user.id) throw bad('Kamu hanya bisa membatalkan reservasi milikmu.', 403);
      (await run(`UPDATE reservasi SET status='dibatalkan' WHERE id=?`, id));
      (await refreshReservasi());
      return { success: true, message: 'Reservasi dibatalkan.' };
    }
    if (aksi === 'diambil') {
      need(user, ['admin']);
      (await run(`UPDATE reservasi SET status='diambil' WHERE id=?`, id));
      return { success: true, message: 'Reservasi ditandai sudah diambil.' };
    }
    throw bad('Aksi tidak dikenal.');
  }
  throw bad('Metode tidak didukung.', 405);
};

// ---------- usulan pengadaan buku ----------
routes.usulan = async ({ method, body, user }) => {
  need(user);
  if (method === 'GET') {
    const sql = `SELECT s.id, s.judul, s.pengarang, s.alasan, s.status, s.catatan_petugas, s.dibuat_pada, u.nama, u.nis
                 FROM usulan_buku s JOIN pengguna u ON u.id = s.id_pengguna`;
    const data = isStaff(user)
      ? (await all(`${sql} ORDER BY CASE s.status WHEN 'menunggu' THEN 1 WHEN 'diterima' THEN 2 WHEN 'dibeli' THEN 3 ELSE 4 END, s.dibuat_pada DESC LIMIT 100`))
      : (await all(`${sql} WHERE s.id_pengguna = ? ORDER BY s.dibuat_pada DESC LIMIT 50`, user.id));
    return { success: true, data, aturan: { maks_menunggu: MAKS_USULAN_MENUNGGU } };
  }
  if (method === 'POST') {
    need(user, ['siswa', 'guru']);
    const judul = str(body.judul), pengarang = str(body.pengarang), alasan = str(body.alasan);
    if (!judul) throw bad('Judul buku wajib diisi.');
    if (len(judul) > 100 || len(pengarang) > 50 || len(alasan) > 255) throw bad('Teks terlalu panjang (judul maks 100, pengarang maks 50, alasan maks 255 karakter).');
    if ((await get('SELECT COUNT(*) AS n FROM buku WHERE LOWER(judul) = LOWER(?)', judul)).n > 0) throw bad('Buku ini sudah ada di katalog perpustakaan.');
    if ((await get(`SELECT COUNT(*) AS n FROM usulan_buku WHERE id_pengguna=? AND status='menunggu'`, user.id)).n >= MAKS_USULAN_MENUNGGU) {
      throw bad(`Kamu masih punya ${MAKS_USULAN_MENUNGGU} usulan yang belum diproses. Tunggu petugas memprosesnya dulu ya.`);
    }
    (await run('INSERT INTO usulan_buku (id_pengguna, judul, pengarang, alasan, dibuat_pada) VALUES (?,?,?,?,?)', user.id, judul, pengarang || null, alasan || null, ts()));
    return { success: true, message: 'Usulan terkirim. Petugas akan meninjaunya.' };
  }
  if (method === 'PUT') {
    need(user, ['admin']);
    const id = int(body.id), status = body.status, catatan = str(body.catatan);
    if (!['diterima', 'ditolak', 'dibeli'].includes(status)) throw bad('Status tidak valid.');
    if (len(catatan) > 255) throw bad('Catatan maksimal 255 karakter.');
    if (!(await get('SELECT id FROM usulan_buku WHERE id = ?', id))) throw bad('Usulan tidak ditemukan.', 404);
    (await run('UPDATE usulan_buku SET status=?, catatan_petugas=? WHERE id=?', status, catatan || null, id));
    return { success: true, message: 'Usulan diperbarui.' };
  }
  throw bad('Metode tidak didukung.', 405);
};

// ---------- pengumuman ----------
routes.pengumuman = async ({ method, body, user }) => {
  if (method === 'GET') {
    return { success: true, data: (await all(`
      SELECT p.id, p.judul, p.isi, p.penting, p.dibuat_pada, u.nama AS penulis
      FROM pengumuman p JOIN pengguna u ON u.id = p.id_penulis
      ORDER BY p.penting DESC, p.dibuat_pada DESC, p.id DESC LIMIT 10`)) };
  }
  need(user, ['admin']);
  if (method === 'POST') {
    const judul = str(body.judul), isi = str(body.isi);
    if (!judul || !isi) throw bad('Judul dan isi pengumuman wajib diisi.');
    if (len(judul) > 100) throw bad('Judul maksimal 100 karakter.');
    if (len(isi) > 1000) throw bad('Isi maksimal 1000 karakter.');
    (await run('INSERT INTO pengumuman (id_penulis, judul, isi, penting, dibuat_pada) VALUES (?,?,?,?,?)', user.id, judul, isi, body.penting ? 1 : 0, ts()));
    return { success: true, message: 'Pengumuman dipublikasikan.' };
  }
  if (method === 'DELETE') {
    (await run('DELETE FROM pengumuman WHERE id = ?', int(body.id)));
    return { success: true, message: 'Pengumuman dihapus.' };
  }
  throw bad('Metode tidak didukung.', 405);
};

// ---------- statistik ----------
routes.statistik = async ({ method, user }) => {
  need(user, ['admin', 'kepala-sekolah']);
  if (method !== 'GET') throw bad('Metode tidak didukung.', 405);
  (await refreshReservasi());
  const now = new Date(), nowS = ts(now), hariIni = tgl(now);
  const one = async (sql, ...p) => Number((await get(sql, ...p)).n) || 0;
  const dipinjam = (await one(`SELECT COUNT(*) AS n FROM riwayat_transaksi WHERE tipe='pinjam' AND status='dipinjam'`));
  const ringkasan = {
    judul_buku: (await one('SELECT COUNT(*) AS n FROM buku')),
    total_eksemplar: (await one('SELECT COALESCE(SUM(stok),0) AS n FROM buku')) + dipinjam,
    anggota: (await one(`SELECT COUNT(*) AS n FROM pengguna WHERE role IN ('siswa','guru')`)),
    dipinjam,
    terlambat: (await one(`SELECT COUNT(*) AS n FROM riwayat_transaksi WHERE tipe='pinjam' AND status='dipinjam' AND waktu_jatuh_tempo < ?`, nowS)),
    total_denda: (await one(`SELECT COALESCE(SUM(denda),0) AS n FROM riwayat_transaksi WHERE tipe='kembali'`)),
    kunjungan_hari_ini: (await one('SELECT COUNT(*) AS n FROM kunjungan WHERE substr(waktu,1,10) = ?', hariIni)),
    reservasi_aktif: (await one(`SELECT COUNT(*) AS n FROM reservasi WHERE status IN ('menunggu','siap')`)),
    usulan_baru: (await one(`SELECT COUNT(*) AS n FROM usulan_buku WHERE status='menunggu'`))
  };
  const bukuPopuler = (await all(`SELECT b.judul AS label, COUNT(*) AS nilai FROM riwayat_transaksi rt JOIN buku b ON b.id = rt.id_buku
                           WHERE rt.tipe='pinjam' GROUP BY b.id, b.judul ORDER BY nilai DESC, b.judul ASC LIMIT 5`));
  const kategoriPopuler = (await all(`SELECT b.kategori AS label, COUNT(*) AS nilai FROM riwayat_transaksi rt JOIN buku b ON b.id = rt.id_buku
                               WHERE rt.tipe='pinjam' GROUP BY b.kategori ORDER BY nilai DESC LIMIT 5`));
  const anggotaAktif = (await all(`SELECT u.nama AS label, COUNT(*) AS nilai FROM riwayat_transaksi rt JOIN pengguna u ON u.id = rt.id_pengguna
                            WHERE rt.tipe='pinjam' AND u.role IN ('siswa','guru') GROUP BY u.id, u.nama ORDER BY nilai DESC, u.nama ASC LIMIT 5`));

  const BLN = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const tren = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = tgl(d).slice(0, 7);
    tren.push({ label: BLN[d.getMonth()], nilai: (await one(`SELECT COUNT(*) AS n FROM riwayat_transaksi WHERE tipe='pinjam' AND substr(waktu,1,7) = ?`, key)) });
  }
  const HARI = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
  const kunj = [];
  for (let i = 6; i >= 0; i--) {
    const d = addDays(now, -i);
    kunj.push({ label: HARI[d.getDay()], nilai: (await one('SELECT COUNT(*) AS n FROM kunjungan WHERE substr(waktu,1,10) = ?', tgl(d))) });
  }
  return { success: true, data: { ringkasan, buku_populer: bukuPopuler, kategori_populer: kategoriPopuler, anggota_aktif: anggotaAktif, tren_pinjam: tren, kunjungan_7hari: kunj } };
};

// ===================== FITUR BARU =====================

// ---------- pinjaman aktif + perpanjangan ----------
async function infoPerpanjang(row, now = new Date()) {
  const tempo = parseTs(row.waktu_jatuh_tempo);
  const sisaMs = tempo ? tempo - now : 0;
  const terlambat = !!tempo && sisaMs < 0;
  let alasan = null;
  if (terlambat) alasan = 'Sudah lewat jatuh tempo, kembalikan bukunya dulu.';
  else if (row.jumlah_perpanjang >= MAKS_PERPANJANG) alasan = `Perpanjangan hanya boleh ${MAKS_PERPANJANG} kali per buku.`;
  else if ((await get(`SELECT COUNT(*) AS n FROM reservasi WHERE id_buku = ? AND status IN ('menunggu','siap') AND id_pengguna <> ?`, row.id_buku, row.id_pengguna)).n > 0) {
    alasan = 'Buku ini sedang diantre anggota lain.';
  }
  return {
    ...row,
    sisa_hari: tempo ? Math.ceil(sisaMs / DAY) : null,
    terlambat,
    hari_terlambat: terlambat ? dateDiff(now, tempo) : 0,
    estimasi_denda: terlambat ? dateDiff(now, tempo) * TARIF_DENDA_PER_HARI : 0,
    bisa_perpanjang: alasan === null,
    alasan_tidak_bisa: alasan
  };
}
routes.pinjaman = async ({ method, user }) => {
  need(user, ['siswa', 'guru']);
  if (method !== 'GET') throw bad('Metode tidak didukung.', 405);
  const rows = (await all(`
    SELECT rt.id, rt.id_pengguna, rt.id_buku, rt.waktu AS waktu_pinjam, rt.waktu_jatuh_tempo, b.judul, b.pengarang, b.cover,
           (SELECT COUNT(*) FROM perpanjangan p WHERE p.id_transaksi = rt.id) AS jumlah_perpanjang
    FROM riwayat_transaksi rt JOIN buku b ON b.id = rt.id_buku
    WHERE rt.id_pengguna = ? AND rt.tipe='pinjam' AND rt.status='dipinjam' ORDER BY rt.waktu_jatuh_tempo ASC`, user.id));
  return { success: true, data: await Promise.all(rows.map((r) => infoPerpanjang(r))), aturan: { masa_pinjam: MASA_PINJAM_HARI, maks_perpanjang: MAKS_PERPANJANG, hari_perpanjang: HARI_PERPANJANG, maks_pinjam: MAKS_PINJAM, tarif_denda: TARIF_DENDA_PER_HARI } };
};
routes.perpanjangan = async ({ method, body, user }) => {
  need(user, ['siswa', 'guru']);
  if (method !== 'POST') throw bad('Metode tidak didukung.', 405);
  const id = int(body.id_transaksi);
  const row = (await get(`
    SELECT rt.id, rt.id_pengguna, rt.id_buku, rt.waktu_jatuh_tempo, b.judul,
           (SELECT COUNT(*) FROM perpanjangan p WHERE p.id_transaksi = rt.id) AS jumlah_perpanjang
    FROM riwayat_transaksi rt JOIN buku b ON b.id = rt.id_buku
    WHERE rt.id = ? AND rt.id_pengguna = ? AND rt.tipe='pinjam' AND rt.status='dipinjam'`, id, user.id));
  if (!row) throw bad('Data peminjaman tidak ditemukan.', 404);
  const info = (await infoPerpanjang(row));
  if (!info.bisa_perpanjang) throw bad(info.alasan_tidak_bisa);
  const lama = parseTs(row.waktu_jatuh_tempo), baru = ts(addDays(lama, HARI_PERPANJANG));
  (await tx(async () => {
    (await run('UPDATE riwayat_transaksi SET waktu_jatuh_tempo = ? WHERE id = ?', baru, id));
    (await run('INSERT INTO perpanjangan (id_transaksi, tempo_lama, tempo_baru, waktu) VALUES (?,?,?,?)', id, row.waktu_jatuh_tempo, baru, ts()));
  }));
  return { success: true, message: `Pinjaman "${row.judul}" diperpanjang ${HARI_PERPANJANG} hari.`, waktu_jatuh_tempo: baru };
};

// ---------- populer ----------
routes.populer = async ({ method, q }) => {
  if (method !== 'GET') throw bad('Metode tidak didukung.', 405);
  const limit = Math.min(12, Math.max(1, int(q.get('limit')) || 8));
  const sejak = tgl(addDays(new Date(), -90));
  const sql = (filter) => `
    SELECT b.id, b.judul, b.pengarang, b.kategori, b.stok, b.cover, COUNT(rt.id) AS jumlah_pinjam,
           COALESCE((SELECT ROUND(AVG(rating),1) FROM ulasan u WHERE u.id_buku = b.id), 0) AS rating_rata,
           (SELECT COUNT(*) FROM ulasan u WHERE u.id_buku = b.id) AS rating_jumlah
    FROM buku b JOIN riwayat_transaksi rt ON rt.id_buku = b.id AND rt.tipe='pinjam' ${filter}
    GROUP BY b.id ORDER BY jumlah_pinjam DESC, b.judul ASC LIMIT ?`;
  let data = (await all(sql(`AND substr(rt.waktu,1,10) >= ?`), sejak, limit));
  let periode = '90 hari terakhir';
  if (data.length < 3) { data = (await all(sql(''), limit)); periode = 'sepanjang waktu'; }
  return { success: true, data, periode };
};

// ---------- ulasan & rating ----------
routes.ulasan = async ({ method, body, user, q }) => {
  if (method === 'GET') {
    const idBuku = int(q.get('id_buku'));
    if (!idBuku) throw bad('ID buku wajib diisi.');
    const data = (await all(`SELECT u.id, u.rating, u.komentar, u.dibuat_pada, p.nama, p.id AS id_pengguna
                      FROM ulasan u JOIN pengguna p ON p.id = u.id_pengguna WHERE u.id_buku = ? ORDER BY u.dibuat_pada DESC, u.id DESC`, idBuku));
    const dist = [0, 0, 0, 0, 0];
    data.forEach((r) => { dist[r.rating - 1]++; });
    const jumlah = data.length;
    const rata = jumlah ? Math.round((data.reduce((a, r) => a + r.rating, 0) / jumlah) * 10) / 10 : 0;
    let boleh = false, pernahPinjam = false;
    if (user && isMember(user)) {
      pernahPinjam = (await get(`SELECT COUNT(*) AS n FROM riwayat_transaksi WHERE id_pengguna=? AND id_buku=? AND tipe='pinjam'`, user.id, idBuku)).n > 0;
      boleh = pernahPinjam;
    }
    return { success: true, data: data.map((r) => ({ ...r, milikku: !!user && r.id_pengguna === user.id })), ringkasan: { rata, jumlah, distribusi: dist }, boleh_mengulas: boleh };
  }
  need(user);
  if (method === 'POST') {
    need(user, ['siswa', 'guru']);
    const idBuku = int(body.id_buku), rating = int(body.rating), komentar = str(body.komentar);
    if (!(await get('SELECT id FROM buku WHERE id = ?', idBuku))) throw bad('Buku tidak ditemukan.', 404);
    if (rating < 1 || rating > 5) throw bad('Pilih rating 1 sampai 5 bintang.');
    if (len(komentar) > 500) throw bad('Ulasan maksimal 500 karakter.');
    if ((await get(`SELECT COUNT(*) AS n FROM riwayat_transaksi WHERE id_pengguna=? AND id_buku=? AND tipe='pinjam'`, user.id, idBuku)).n === 0) {
      throw bad('Kamu bisa mengulas buku setelah pernah meminjamnya.');
    }
    (await run(`INSERT INTO ulasan (id_pengguna, id_buku, rating, komentar, dibuat_pada) VALUES (?,?,?,?,?)
         ON CONFLICT(id_pengguna, id_buku) DO UPDATE SET rating = excluded.rating, komentar = excluded.komentar, dibuat_pada = excluded.dibuat_pada`,
      user.id, idBuku, rating, komentar || null, ts()));
    return { success: true, message: 'Terima kasih! Ulasanmu tersimpan.' };
  }
  if (method === 'DELETE') {
    const id = int(body.id);
    const r = (await get('SELECT id_pengguna FROM ulasan WHERE id = ?', id));
    if (!r) throw bad('Ulasan tidak ditemukan.', 404);
    if (user.role !== 'admin' && r.id_pengguna !== user.id) throw bad('Kamu hanya bisa menghapus ulasanmu sendiri.', 403);
    (await run('DELETE FROM ulasan WHERE id = ?', id));
    return { success: true, message: 'Ulasan dihapus.' };
  }
  throw bad('Metode tidak didukung.', 405);
};

// ---------- favorit ----------
routes.favorit = async ({ method, body, user }) => {
  need(user, ['siswa', 'guru']);
  if (method === 'GET') return { success: true, data: (await all('SELECT id_buku FROM favorit WHERE id_pengguna = ? ORDER BY dibuat_pada DESC', user.id)).map((r) => r.id_buku) };
  if (method === 'POST') {
    const idBuku = int(body.id_buku);
    if (!(await get('SELECT id FROM buku WHERE id = ?', idBuku))) throw bad('Buku tidak ditemukan.', 404);
    const ada = (await get('SELECT 1 AS x FROM favorit WHERE id_pengguna = ? AND id_buku = ?', user.id, idBuku));
    if (ada) (await run('DELETE FROM favorit WHERE id_pengguna = ? AND id_buku = ?', user.id, idBuku));
    else (await run('INSERT INTO favorit (id_pengguna, id_buku, dibuat_pada) VALUES (?,?,?)', user.id, idBuku, ts()));
    return { success: true, favorit: !ada, message: ada ? 'Dihapus dari favorit.' : 'Ditambahkan ke favorit.' };
  }
  throw bad('Metode tidak didukung.', 405);
};

// ---------- profil membaca & lencana ----------
const LEVEL = [
  { min: 0, nama: 'Pembaca Baru', ikon: 'fa-seedling' },
  { min: 2, nama: 'Penjelajah Buku', ikon: 'fa-compass' },
  { min: 5, nama: 'Kutu Buku', ikon: 'fa-book-open-reader' },
  { min: 10, nama: 'Pustakawan Muda', ikon: 'fa-graduation-cap' },
  { min: 20, nama: 'Duta Literasi', ikon: 'fa-crown' }
];
function weekIndex(d) { // nomor minggu (awal minggu = Senin)
  const x = startOfDay(d); x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return Math.round(x.getTime() / DAY / 7);
}
routes.profil = async ({ method, user }) => {
  need(user, ['siswa', 'guru']);
  if (method !== 'GET') throw bad('Metode tidak didukung.', 405);
  const uid = user.id;
  const n = async (sql, ...p) => Number((await get(sql, ...p)).n) || 0;
  const totalPinjam = (await n(`SELECT COUNT(*) AS n FROM riwayat_transaksi WHERE id_pengguna=? AND tipe='pinjam'`, uid));
  const bukuDibaca = (await n(`SELECT COUNT(DISTINCT id_buku) AS n FROM riwayat_transaksi WHERE id_pengguna=? AND tipe='pinjam' AND status='dikembalikan'`, uid));
  const tepatWaktu = (await n(`SELECT COUNT(*) AS n FROM riwayat_transaksi WHERE id_pengguna=? AND tipe='kembali' AND denda=0`, uid));
  const kunjungan = (await n('SELECT COUNT(*) AS n FROM kunjungan WHERE id_pengguna=?', uid));
  const ulasan = (await n('SELECT COUNT(*) AS n FROM ulasan WHERE id_pengguna=?', uid));
  const favorit = (await n('SELECT COUNT(*) AS n FROM favorit WHERE id_pengguna=?', uid));
  const genre = (await n(`SELECT COUNT(DISTINCT b.kategori) AS n FROM riwayat_transaksi rt JOIN buku b ON b.id=rt.id_buku WHERE rt.id_pengguna=? AND rt.tipe='pinjam'`, uid));
  const totalDenda = (await n(`SELECT COALESCE(SUM(denda),0) AS n FROM riwayat_transaksi WHERE id_pengguna=? AND tipe='kembali'`, uid));

  // minggu beruntun: minggu dengan minimal 1 aktivitas (kunjungan / pinjam)
  const weeks = new Set();
  for (const r of (await all(`SELECT waktu FROM kunjungan WHERE id_pengguna=? UNION ALL SELECT waktu FROM riwayat_transaksi WHERE id_pengguna=? AND tipe='pinjam'`, uid, uid))) weeks.add(weekIndex(parseTs(r.waktu)));
  let w = weekIndex(new Date());
  if (!weeks.has(w)) w -= 1; // minggu ini belum ada aktivitas: streak belum putus
  let streak = 0;
  while (weeks.has(w)) { streak++; w--; }

  const lvIdx = LEVEL.reduce((acc, l, i) => (bukuDibaca >= l.min ? i : acc), 0);
  const next = LEVEL[lvIdx + 1] || null;
  const level = {
    ...LEVEL[lvIdx], indeks: lvIdx, berikutnya: next ? next.nama : null,
    target: next ? next.min : null,
    progres: next ? Math.round(((bukuDibaca - LEVEL[lvIdx].min) / (next.min - LEVEL[lvIdx].min)) * 100) : 100
  };
  const lencana = [
    { id: 'pertama', nama: 'Langkah Pertama', deskripsi: 'Meminjam buku pertamamu', ikon: 'fa-shoe-prints', nilai: totalPinjam, target: 1 },
    { id: 'kutu', nama: 'Kutu Buku', deskripsi: 'Menyelesaikan 5 buku', ikon: 'fa-book-bookmark', nilai: bukuDibaca, target: 5 },
    { id: 'tepat', nama: 'Tepat Waktu', deskripsi: 'Mengembalikan 3 buku tanpa denda', ikon: 'fa-stopwatch', nilai: tepatWaktu, target: 3 },
    { id: 'genre', nama: 'Lintas Genre', deskripsi: 'Meminjam dari 3 kategori berbeda', ikon: 'fa-shapes', nilai: genre, target: 3 },
    { id: 'kritikus', nama: 'Kritikus Cilik', deskripsi: 'Menulis ulasan pertamamu', ikon: 'fa-pen-nib', nilai: ulasan, target: 1 },
    { id: 'kolektor', nama: 'Kolektor Favorit', deskripsi: 'Menyimpan 5 buku favorit', ikon: 'fa-heart', nilai: favorit, target: 5 },
    { id: 'rajin', nama: 'Tamu Setia', deskripsi: 'Check-in kunjungan 5 kali', ikon: 'fa-door-open', nilai: kunjungan, target: 5 },
    { id: 'konsisten', nama: 'Konsisten', deskripsi: 'Aktif 3 minggu berturut-turut', ikon: 'fa-fire', nilai: streak, target: 3 }
  ].map((l) => ({ ...l, diraih: l.nilai >= l.target, nilai: Math.min(l.nilai, l.target) }));

  return { success: true, data: { total_pinjam: totalPinjam, buku_dibaca: bukuDibaca, tepat_waktu: tepatWaktu, kunjungan, ulasan, favorit, total_denda: totalDenda, minggu_beruntun: streak, level, lencana } };
};

routes.health = async () => {
  await get('SELECT 1 AS connected');
  return { success: true, status: 'ok', waktu: ts(), db: path.basename(DB_PATH) };
};

// ===================== HTTP =====================
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.map': 'application/json', '.txt': 'text/plain; charset=utf-8'
};
const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.json', '.svg', '.webmanifest', '.txt']);
const gzCache = new Map();

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 12 * 1024 * 1024) { reject(bad('Ukuran data terlalu besar.', 413)); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}); } catch (e) { reject(bad('Format data tidak valid.')); }
    });
    req.on('error', reject);
  });
}
function sendJson(req, res, code, data) {
  let buf = Buffer.from(JSON.stringify(data));
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (buf.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) { buf = zlib.gzipSync(buf); headers['Content-Encoding'] = 'gzip'; }
  headers['Content-Length'] = buf.length;
  res.writeHead(code, headers); res.end(buf);
}

async function handleApi(req, res, url) {
  const name = decodeURIComponent(url.pathname.slice('/api/'.length)).replace(/\.php$/i, '').replace(/\/+$/, '');
  const handler = Object.prototype.hasOwnProperty.call(routes, name) ? routes[name] : null;
  if (!handler) return sendJson(req, res, 404, { success: false, message: 'Endpoint tidak ditemukan.' });
  try {
    const method = req.method;
    if (method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const body = ['POST', 'PUT', 'DELETE'].includes(method) ? await readBody(req) : {};
    if (name === 'pengguna') body.__auth = req.headers.authorization || '';
    const result = await handler({ req, method, q: url.searchParams, body, user: (await authUser(req)) });
    sendJson(req, res, 200, result);
  } catch (e) {
    if (e instanceof HttpError) return sendJson(req, res, e.code, { success: false, message: e.message });
    console.error('[API ERROR]', req.method, url.pathname, e);
    sendJson(req, res, 500, { success: false, message: 'Terjadi kesalahan di server.' });
  }
}

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  let rel;
  try { rel = decodeURIComponent(url.pathname); }
  catch (_) { res.writeHead(400); return res.end('Bad Request'); }
  let file;
  if (rel === '/' || rel === '/index.html') {
    file = path.join(__dirname, 'index.html');
    rel = '/index.html';
  } else if (rel === '/manifest.webmanifest' || rel === '/sw.js') {
    file = path.join(__dirname, rel.slice(1));
  } else if (rel.startsWith('/public/')) {
    const segments = rel.split('/');
    if (segments.some((segment) => segment.startsWith('.')) || path.extname(rel).toLowerCase() === '.php') {
      res.writeHead(403); return res.end('Forbidden');
    }
    file = path.resolve(__dirname, `.${rel}`);
    if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 — halaman tidak ditemukan');
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 — halaman tidak ditemukan');
    }
    const ext = path.extname(file).toLowerCase();
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': rel.startsWith('/public/vendor/') || ext === '.woff2' ? 'public, max-age=604800' : 'no-cache'
    };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
    let buf = fs.readFileSync(file);
    if (COMPRESSIBLE.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      let c = gzCache.get(file);
      if (!c || c.etag !== etag) { c = { etag, buf: zlib.gzipSync(buf) }; gzCache.set(file, c); }
      buf = c.buf; headers['Content-Encoding'] = 'gzip'; headers.Vary = 'Accept-Encoding';
    }
    headers['Content-Length'] = buf.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

function onRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
  serveStatic(req, res, url);
}

// ===================== START =====================
async function start() {
  const seeded = seedIfEmpty();
  (await run('DELETE FROM sesi WHERE kedaluwarsa < ?', ts()));
  setInterval(async () => { try { (await run('DELETE FROM sesi WHERE kedaluwarsa < ?', ts())); } catch (_) { /* abaikan */ } }, 3600000).unref();

  const PORT = int(process.env.PORT) || 3000;
  const HOST = process.env.HOST || '0.0.0.0';
  const useTls = process.env.HTTPS_KEY && process.env.HTTPS_CERT;
  const server = useTls
    ? https.createServer({ key: fs.readFileSync(process.env.HTTPS_KEY), cert: fs.readFileSync(process.env.HTTPS_CERT) }, onRequest)
    : http.createServer(onRequest);

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`\n✖ Port ${PORT} sedang dipakai aplikasi lain. Coba: PORT=3001 npm start\n`);
    else console.error(e);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    const proto = useTls ? 'https' : 'http';
    console.log('\n  📚 Sistem Informasi Perpustakaan SMAN 15 Kota Tangerang');
    console.log('  ─────────────────────────────────────────────────────');
    if (seeded) console.log('  ✔ Database baru dibuat & diisi data contoh');
    console.log(`  ✔ Database : ${DB_PATH}`);
    console.log(`  ✔ Lokal    : ${proto}://localhost:${PORT}`);
    for (const list of Object.values(os.networkInterfaces())) {
      for (const i of list || []) if (i.family === 'IPv4' && !i.internal) console.log(`  ✔ Jaringan : ${proto}://${i.address}:${PORT}   (buka dari HP/komputer lain di WiFi yang sama)`);
    }
    console.log('  ─────────────────────────────────────────────────────');
    console.log('  Login pustakawan contoh → username: admin | password: 123412');
    console.log('  Tekan Ctrl+C untuk menghentikan server.\n');
  });
  const stop = () => { try { db.close(); } catch (_) { /* sudah tertutup */ } process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

if (require.main === module) start().catch((e) => { console.error(e); process.exit(1); });
module.exports = { onRequest, routes };
