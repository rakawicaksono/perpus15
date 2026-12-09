# Sistem Informasi Perpustakaan SMAN 15 Kota Tangerang

## Hosting di InfinityFree

InfinityFree menjalankan PHP dan MySQL, bukan Node.js. Halaman utama `index.html` berada langsung di akar proyek supaya bisa menjadi `htdocs/index.html`. Aset dan API tetap ada di `public/`.

1. Buat database MySQL dari panel InfinityFree dan buka database itu di phpMyAdmin.
2. Impor berurutan: `infinityfree/database.sql`, `infinityfree/catalog-seed.sql`, `infinityfree/users-seed.sql`, lalu `infinityfree/admin-seed.sql`. Seed users berisi 5 akun anggota; seed admin membuat atau mereset akun admin dengan hash password yang kompatibel dengan PHP. Seed akun berisi data pribadi, jangan unggah ke `htdocs`, commit, atau bagikan.
3. Di File Manager, buka `htdocs`. Unggah `index.html`, `manifest.webmanifest`, `sw.js`, `.htaccess`, `setup-admin.php`, dan folder `public/` beserta seluruh isinya. Jangan unggah folder proyek atau file Node.js.
4. Salin `public/api/config.example.php` menjadi `config.php`, isi host, nama database, username, dan password sesuai panel InfinityFree, lalu unggah ke `htdocs/public/api/config.php`. Jangan bagikan atau commit file tersebut.
5. Login admin dengan username `admin` dan password awal yang diberikan saat penyiapan. Jika login gagal, impor ulang `admin-seed.sql` untuk mereset akun tersebut. Jika tidak memakai seed, buat admin lewat `https://DOMAIN-KAMU/setup-admin.php`. Setelah login berhasil, hapus `setup-admin.php` dari `htdocs` dan segera ganti password melalui **Manajemen User** → **Ganti Password**. Akun anggota lama memakai NIS dan password kosong, seperti sebelumnya.
6. Uji `https://DOMAIN-KAMU/api/health` (harus `db: "mysql"`) dan `https://DOMAIN-KAMU/api/buku` (harus berisi katalog). `.htaccess` di akar mengarahkan API ke `public/api/index.php`.

Database pada akun InfinityFree harus dibuat lewat panel akunmu; file SQL di atas adalah skema, katalog, dan akun anggota untuk diimpor. Data dari layanan hosting lama tidak otomatis diubah atau dipindahkan.

## Menjalankan versi lokal

Perlu Node.js 22.13+. Jalankan `npm start`, lalu buka http://localhost:3000. Server lokal memakai SQLite di `data/perpustakaan.db` dan mengisi data contoh otomatis saat database baru dibuat. Kredensial contoh lokal: `admin` / `123412`; jangan gunakan untuk hosting.

Semua ikon, font, QR, dan Excel sudah tersedia di `public/vendor`. Scan QR membutuhkan HTTPS di hosting.

## Fitur

Katalog dan kategori, akun/role, pinjam-kembali, laporan, statistik, buku tamu, reservasi, usulan buku, pengumuman, ulasan, favorit, perpanjangan pinjaman, profil membaca, dan PWA.

Untuk layanan hosting publik, ganti kredensial admin contoh dan pastikan pemrosesan data anggota sesuai izin/kebijakan sekolah.
