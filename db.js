'use strict';
/**
 * db.js — Local development database.
 * Nama tabel & kolom SENGAJA dipertahankan sama dengan versi MySQL
 * (buku, kategori, pengguna, riwayat_transaksi, laporan, kunjungan,
 * reservasi, perpanjangan, usulan_buku, pengumuman) agar rancangan basis data
 * di BAB III tetap berlaku. Tabel baru: ulasan, favorit, sesi.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'perpustakaan.db');
const { DatabaseSync } = require('node:sqlite');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

// ---------- util waktu (zona waktu lokal server, format sama dgn MySQL) ----------
const p2 = (n) => String(n).padStart(2, '0');
function ts(d = new Date()) {
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}
function tgl(d = new Date()) { return ts(d).slice(0, 10); }
function parseTs(s) { return s ? new Date(String(s).replace(' ', 'T')) : null; }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }

// ---------- password (scrypt, bawaan Node) ----------
function hashPassword(pw) {
  if (!pw) return '';
  const salt = crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(pw, salt, 32).toString('hex');
  return `scrypt$${salt}$${h}`;
}
function verifyPassword(pw, stored) {
  if (!stored) return pw === '' || pw == null;
  if (!stored.startsWith('scrypt$')) return stored === pw; // kompatibel data lama (teks biasa)
  const [, salt, h] = stored.split('$');
  const test = crypto.scryptSync(pw || '', salt, 32);
  const real = Buffer.from(h, 'hex');
  return real.length === test.length && crypto.timingSafeEqual(real, test);
}

// ---------- skema ----------
db.exec(`
CREATE TABLE IF NOT EXISTS buku (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  judul TEXT NOT NULL,
  pengarang TEXT NOT NULL,
  kategori TEXT NOT NULL,
  stok INTEGER NOT NULL DEFAULT 0,
  cover TEXT,
  penerbit TEXT,
  tahun INTEGER,
  isbn TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS kategori (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nama_kategori TEXT NOT NULL UNIQUE,
  keterangan TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS pengguna (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nis TEXT NOT NULL UNIQUE,
  nama TEXT NOT NULL,
  password TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'siswa' CHECK (role IN ('admin','guru','siswa','kepala-sekolah')),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS riwayat_transaksi (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_pengguna INTEGER NOT NULL REFERENCES pengguna(id) ON DELETE CASCADE,
  id_buku INTEGER NOT NULL REFERENCES buku(id) ON DELETE CASCADE,
  tipe TEXT NOT NULL CHECK (tipe IN ('pinjam','kembali')),
  status TEXT NOT NULL DEFAULT 'dipinjam' CHECK (status IN ('dipinjam','dikembalikan')),
  kondisi_buku TEXT CHECK (kondisi_buku IN ('baik','rusak','hilang')),
  denda INTEGER NOT NULL DEFAULT 0,
  waktu TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  waktu_jatuh_tempo TEXT,
  waktu_kembali TEXT
);
CREATE INDEX IF NOT EXISTS idx_rt_user ON riwayat_transaksi(id_pengguna);
CREATE INDEX IF NOT EXISTS idx_rt_buku ON riwayat_transaksi(id_buku);
CREATE TABLE IF NOT EXISTS laporan (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_pengirim INTEGER NOT NULL REFERENCES pengguna(id) ON DELETE CASCADE,
  id_penerima INTEGER NOT NULL REFERENCES pengguna(id) ON DELETE CASCADE,
  judul TEXT NOT NULL,
  isi TEXT NOT NULL DEFAULT '',
  total_buku INTEGER NOT NULL DEFAULT 0,
  total_anggota INTEGER NOT NULL DEFAULT 0,
  total_dipinjam INTEGER NOT NULL DEFAULT 0,
  total_terlambat INTEGER NOT NULL DEFAULT 0,
  dibaca INTEGER NOT NULL DEFAULT 0,
  dikirim_pada TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS kunjungan (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_pengguna INTEGER NOT NULL REFERENCES pengguna(id) ON DELETE CASCADE,
  keperluan TEXT NOT NULL DEFAULT 'membaca' CHECK (keperluan IN ('membaca','meminjam','mengembalikan','belajar','lainnya')),
  waktu TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_kunj_waktu ON kunjungan(waktu);
CREATE TABLE IF NOT EXISTS reservasi (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_pengguna INTEGER NOT NULL REFERENCES pengguna(id) ON DELETE CASCADE,
  id_buku INTEGER NOT NULL REFERENCES buku(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'menunggu' CHECK (status IN ('menunggu','siap','diambil','dibatalkan','kadaluarsa')),
  waktu_reservasi TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  batas_ambil TEXT
);
CREATE TABLE IF NOT EXISTS perpanjangan (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_transaksi INTEGER NOT NULL REFERENCES riwayat_transaksi(id) ON DELETE CASCADE,
  tempo_lama TEXT,
  tempo_baru TEXT,
  waktu TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS usulan_buku (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_pengguna INTEGER NOT NULL REFERENCES pengguna(id) ON DELETE CASCADE,
  judul TEXT NOT NULL,
  pengarang TEXT,
  alasan TEXT,
  status TEXT NOT NULL DEFAULT 'menunggu' CHECK (status IN ('menunggu','diterima','ditolak','dibeli')),
  catatan_petugas TEXT,
  dibuat_pada TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS pengumuman (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_penulis INTEGER NOT NULL REFERENCES pengguna(id) ON DELETE CASCADE,
  judul TEXT NOT NULL,
  isi TEXT NOT NULL,
  penting INTEGER NOT NULL DEFAULT 0,
  dibuat_pada TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
-- tabel baru (fitur interaktif)
CREATE TABLE IF NOT EXISTS ulasan (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_pengguna INTEGER NOT NULL REFERENCES pengguna(id) ON DELETE CASCADE,
  id_buku INTEGER NOT NULL REFERENCES buku(id) ON DELETE CASCADE,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  komentar TEXT,
  dibuat_pada TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (id_pengguna, id_buku)
);
CREATE TABLE IF NOT EXISTS favorit (
  id_pengguna INTEGER NOT NULL REFERENCES pengguna(id) ON DELETE CASCADE,
  id_buku INTEGER NOT NULL REFERENCES buku(id) ON DELETE CASCADE,
  dibuat_pada TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (id_pengguna, id_buku)
);
CREATE TABLE IF NOT EXISTS sesi (
  token TEXT PRIMARY KEY,
  id_pengguna INTEGER NOT NULL REFERENCES pengguna(id) ON DELETE CASCADE,
  dibuat_pada TEXT NOT NULL,
  kedaluwarsa TEXT NOT NULL
);
`);

// ---------- data awal (diambil dari dump MySQL lama) ----------
function seedIfEmpty() {
  const n = db.prepare('SELECT COUNT(*) AS n FROM pengguna').get().n;
  if (n > 0) return false;
  const seedFile = path.join(__dirname, 'seed.json');
  if (!fs.existsSync(seedFile)) return false;
  const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));

  const bad = new Set([0, 978, 2147483647]); // nilai ISBN rusak akibat kolom INT di MySQL lama
  db.exec('BEGIN');
  try {
    const insert = (table, rows, map = (r) => r) => {
      for (const raw of rows || []) {
        const r = map({ ...raw });
        const cols = Object.keys(r);
        db.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
          .run(...cols.map((c) => r[c]));
      }
    };
    insert('kategori', seed.kategori);
    insert('pengguna', seed.pengguna, (r) => { r.password = hashPassword(r.password || ''); return r; });
    insert('buku', seed.buku, (r) => {
      r.isbn = r.isbn == null || bad.has(r.isbn) ? null : String(r.isbn);
      if (!r.penerbit) r.penerbit = null;
      return r;
    });
    insert('riwayat_transaksi', seed.riwayat_transaksi);
    insert('laporan', seed.laporan);
    // pengumuman sambutan
    db.prepare('INSERT INTO pengumuman (id_penulis, judul, isi, penting, dibuat_pada) VALUES (?,?,?,?,?)').run(
      1, 'Selamat datang di layanan baru perpustakaan',
      'Kini kamu bisa memesan buku yang sedang habis, memperpanjang pinjaman, memberi ulasan, dan mengusulkan buku baru langsung dari dashboard.',
      1, ts());
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return true;
}

function tx(fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r.then((value) => {
        db.exec('COMMIT');
        return value;
      }, (error) => {
        try { db.exec('ROLLBACK'); } catch (_) { /* sudah rollback */ }
        throw error;
      });
    }
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* sudah rollback */ }
    throw e;
  }
}

module.exports = { db, tx, seedIfEmpty, ts, tgl, parseTs, addDays, hashPassword, verifyPassword, DB_PATH };
