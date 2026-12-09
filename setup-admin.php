<?php
declare(strict_types=1);

session_start();
date_default_timezone_set('Asia/Jakarta');
header('Content-Type: text/html; charset=utf-8');
header('X-Content-Type-Options: nosniff');
header('Cache-Control: no-store');

$message = '';
$done = false;
$pdo = null;
try {
    $configPath = __DIR__ . '/public/api/config.php';
    if (!is_file($configPath)) {
        throw new RuntimeException('Upload public/api/config.php setelah menyalin dan mengisi public/api/config.example.php.');
    }
    $config = require $configPath;
    $pdo = new PDO(
        sprintf('mysql:host=%s;dbname=%s;charset=utf8mb4', $config['host'], $config['database']),
        $config['username'],
        $config['password'],
        [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]
    );
    $pdo->exec("SET time_zone = '+07:00'");
    $hasAdmin = (int) $pdo->query("SELECT COUNT(*) FROM pengguna WHERE role='admin'")->fetchColumn() > 0;
    if ($hasAdmin) {
        $done = true;
        $message = 'Akun admin sudah dibuat. Demi keamanan, hapus file setup-admin.php dari hosting.';
    } else {
        if (empty($_SESSION['setup_csrf'])) {
            $_SESSION['setup_csrf'] = bin2hex(random_bytes(32));
        }
        if ($_SERVER['REQUEST_METHOD'] === 'POST') {
            $csrf = (string) ($_POST['csrf'] ?? '');
            if (!hash_equals($_SESSION['setup_csrf'], $csrf)) {
                throw new RuntimeException('Permintaan tidak valid. Muat ulang halaman dan coba lagi.');
            }
            $username = trim((string) ($_POST['username'] ?? ''));
            $password = (string) ($_POST['password'] ?? '');
            $confirm = (string) ($_POST['confirm'] ?? '');
            if (!preg_match('/^[A-Za-z0-9._-]{3,50}$/', $username)) {
                throw new RuntimeException('Username harus 3-50 karakter dan hanya boleh berisi huruf, angka, titik, garis bawah, atau tanda hubung.');
            }
            if (strlen($password) < 12 || strlen($password) > 200) {
                throw new RuntimeException('Password admin harus 12-200 karakter.');
            }
            if (!hash_equals($password, $confirm)) {
                throw new RuntimeException('Konfirmasi password tidak sama.');
            }
            $stmt = $pdo->prepare("SELECT COUNT(*) FROM pengguna WHERE role='admin'");
            $stmt->execute();
            if ((int) $stmt->fetchColumn() > 0) {
                $done = true;
                $message = 'Akun admin sudah dibuat. Demi keamanan, hapus file setup-admin.php dari hosting.';
            } else {
                $stmt = $pdo->prepare('INSERT INTO pengguna (nis,nama,password,role) VALUES (?,?,?,\'admin\')');
                $stmt->execute([$username, 'Administrator', password_hash($password, PASSWORD_DEFAULT)]);
                $done = true;
                $message = 'Akun admin berhasil dibuat. Hapus file setup-admin.php dari hosting sekarang.';
                unset($_SESSION['setup_csrf']);
            }
        }
    }
} catch (Throwable $error) {
    $message = $error->getMessage();
}

function h(string $value): string
{
    return htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
}
?>
<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>Setup Admin Perpustakaan</title>
  <style>
    body{font:16px system-ui,sans-serif;background:#f3f5f8;color:#182433;margin:0;padding:32px}
    main{max-width:520px;margin:6vh auto;background:#fff;padding:28px;border-radius:12px;box-shadow:0 8px 32px #0001}
    label{display:block;font-weight:600;margin:18px 0 6px}
    input{box-sizing:border-box;width:100%;padding:12px;border:1px solid #bbc5d0;border-radius:7px;font:inherit}
    button{margin-top:22px;padding:12px 18px;border:0;border-radius:7px;background:#1e4d8c;color:white;font:inherit;font-weight:700;cursor:pointer}
    .message{padding:12px;background:#eef4fb;border-radius:7px;line-height:1.5}
    small{color:#596777}
  </style>
</head>
<body>
<main>
  <h1>Siapkan akun admin</h1>
  <?php if ($message !== ''): ?><p class="message"><?= h($message) ?></p><?php endif; ?>
  <?php if (!$done && $pdo instanceof PDO): ?>
    <p>Buat akun admin pertama untuk mengelola aplikasi. Gunakan password unik yang panjang.</p>
    <form method="post" autocomplete="off">
      <input type="hidden" name="csrf" value="<?= h((string) ($_SESSION['setup_csrf'] ?? '')) ?>">
      <label for="username">Username admin</label>
      <input id="username" name="username" required minlength="3" maxlength="50" pattern="[A-Za-z0-9._-]+" autocomplete="username">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required minlength="12" maxlength="200" autocomplete="new-password">
      <label for="confirm">Ulangi password</label>
      <input id="confirm" name="confirm" type="password" required minlength="12" maxlength="200" autocomplete="new-password">
      <button type="submit">Buat akun admin</button>
    </form>
    <p><small>Halaman setup terkunci setelah akun admin pertama dibuat. Hapus setup-admin.php sesudahnya.</small></p>
  <?php endif; ?>
</main>
</body>
</html>
