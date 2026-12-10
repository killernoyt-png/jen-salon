<?php
declare(strict_types=1);

$config = require __DIR__ . '/config.php';

// --- Cross-origin access (GitHub Pages website -> this hosted API) -------------------------
$requestOrigin = rtrim(strtolower((string) ($_SERVER['HTTP_ORIGIN'] ?? '')), '/');
$allowedOrigins = array_map(
    static fn ($origin): string => rtrim(strtolower((string) $origin), '/'),
    (array) ($config['allowed_origins'] ?? [])
);
$crossOriginAllowed = $requestOrigin !== '' && in_array($requestOrigin, $allowedOrigins, true);
$requestIsHttps = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
    || strtolower((string) ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '')) === 'https';

ini_set('session.use_strict_mode', '1');
session_set_cookie_params([
    'httponly' => true,
    'secure' => $requestIsHttps,
    // Cross-site cookies (website on github.io, API on another domain) need SameSite=None over HTTPS.
    'samesite' => ($crossOriginAllowed && $requestIsHttps) ? 'None' : 'Lax',
]);
session_start();
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('Vary: Origin');
if ($crossOriginAllowed) {
    header('Access-Control-Allow-Origin: ' . $_SERVER['HTTP_ORIGIN']);
    header('Access-Control-Allow-Credentials: true');
    header('Access-Control-Allow-Headers: Content-Type, X-CSRF-Token');
    header('Access-Control-Allow-Methods: GET, POST, OPTIONS');
    header('Access-Control-Max-Age: 600');
}
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
    http_response_code(204);
    exit;
}

function isLoopbackRequest(): bool
{
    return in_array($_SERVER['REMOTE_ADDR'] ?? '', ['127.0.0.1', '::1'], true);
}

// Online (non-localhost) admin sessions must replace the default 1234 password first.
function adminNeedsPasswordChange(string $passwordHash): bool
{
    return !isLoopbackRequest() && password_verify('1234', $passwordHash);
}

function respond(int $status, array $body): never
{
    http_response_code($status);
    echo json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}

function requestData(): array
{
    $raw = file_get_contents('php://input');
    if ($raw === false || strlen($raw) > 16384) {
        respond(413, ['error' => 'Request body is too large.']);
    }
    $data = json_decode($raw, true);
    if (!is_array($data)) {
        respond(400, ['error' => 'A valid JSON object is required.']);
    }
    return $data;
}

function database(array $config): PDO
{
    static $pdo;
    if ($pdo instanceof PDO) {
        return $pdo;
    }
    $dsn = sprintf(
        'mysql:host=%s;port=%s;dbname=%s;charset=utf8mb4',
        $config['db_host'],
        $config['db_port'],
        $config['db_name']
    );
    $pdo = new PDO($dsn, $config['db_user'], $config['db_password'], [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_EMULATE_PREPARES => false,
        PDO::MYSQL_ATTR_SSL_VERIFY_SERVER_CERT => false,
    ]);
    return $pdo;
}

function ensureBookingPaymentMethodColumn(PDO $pdo): void
{
    static $checked = false;
    if ($checked) {
        return;
    }
    $checked = true;
    $column = $pdo->query("SHOW COLUMNS FROM bookings LIKE 'payment_method'")->fetch();
    if (!$column) {
        $pdo->exec("ALTER TABLE bookings ADD COLUMN payment_method ENUM('cash', 'gcash') NOT NULL DEFAULT 'cash' AFTER payment_status");
    }
}

function ensureBookingExtrasSchema(PDO $pdo): void
{
    static $checked = false;
    if ($checked) {
        return;
    }
    $checked = true;
    ensureBookingPaymentMethodColumn($pdo);
    $columns = [
        'client_email' => "ALTER TABLE bookings ADD COLUMN client_email VARCHAR(190) NOT NULL DEFAULT '' AFTER client_name",
        'client_account_id' => "ALTER TABLE bookings ADD COLUMN client_account_id BIGINT UNSIGNED NULL AFTER client_email",
        'status_note' => "ALTER TABLE bookings ADD COLUMN status_note VARCHAR(300) NOT NULL DEFAULT '' AFTER reward_requested",
        'cancelled_by' => "ALTER TABLE bookings ADD COLUMN cancelled_by ENUM('admin', 'client') NULL AFTER status_note",
        'approved_at' => "ALTER TABLE bookings ADD COLUMN approved_at DATETIME NULL AFTER cancelled_by",
        'cancelled_at' => "ALTER TABLE bookings ADD COLUMN cancelled_at DATETIME NULL AFTER approved_at",
    ];
    foreach ($columns as $col => $ddl) {
        $exists = $pdo->query("SHOW COLUMNS FROM bookings LIKE '{$col}'")->fetch();
        if (!$exists) {
            $pdo->exec($ddl);
        }
    }
    $pdo->exec(
        "CREATE TABLE IF NOT EXISTS booking_slots (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            slot_date DATE NOT NULL,
            slot_time VARCHAR(16) NOT NULL,
            stylist_id BIGINT UNSIGNED NOT NULL,
            capacity INT UNSIGNED NOT NULL DEFAULT 1,
            is_extra TINYINT(1) NOT NULL DEFAULT 0,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uq_booking_slots (slot_date, slot_time, stylist_id),
            CONSTRAINT fk_booking_slots_stylist FOREIGN KEY (stylist_id) REFERENCES stylists (id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
    );
    $pdo->exec(
        "CREATE TABLE IF NOT EXISTS booking_notifications (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            booking_id BIGINT UNSIGNED NOT NULL,
            recipient_email VARCHAR(190) NOT NULL,
            event_type VARCHAR(40) NOT NULL,
            subject VARCHAR(255) NOT NULL,
            message_body TEXT NOT NULL,
            delivery_status VARCHAR(30) NOT NULL DEFAULT 'pending',
            error_message VARCHAR(500) NOT NULL DEFAULT '',
            is_read TINYINT(1) NOT NULL DEFAULT 0,
            sent_at DATETIME NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_booking_notifications_booking (booking_id, created_at),
            CONSTRAINT fk_booking_notifications_booking FOREIGN KEY (booking_id) REFERENCES bookings (id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
    );
    $isReadCol = $pdo->query("SHOW COLUMNS FROM booking_notifications LIKE 'is_read'")->fetch();
    if (!$isReadCol) {
        $pdo->exec("ALTER TABLE booking_notifications ADD COLUMN is_read TINYINT(1) NOT NULL DEFAULT 0 AFTER error_message");
    }
}

function insertBookingNotification(PDO $pdo, int $bookingId, string $eventType, string $note = ''): ?array
{
    $stmt = $pdo->prepare(
        'SELECT b.id, b.client_name, b.client_email, b.appointment_at, b.quoted_amount, b.paid_amount,
                b.status, b.payment_status, b.payment_method, b.status_note, s.name AS service_name, st.name AS stylist_name
         FROM bookings b
         JOIN services s ON s.id = b.service_id
         JOIN stylists st ON st.id = b.stylist_id
         WHERE b.id = ?'
    );
    $stmt->execute([$bookingId]);
    $bk = $stmt->fetch();
    if (!$bk) {
        return null;
    }
    $effectiveNote = $note !== '' ? $note : (string) $bk['status_note'];
    $amt = '₱' . number_format((float) ($bk['paid_amount'] ?? $bk['quoted_amount']), 2);
    $recipient = strtolower(trim((string) $bk['client_email']));
    if ($eventType === 'approved') {
        $subject = "Jen's Salon · Booking #{$bookingId} Approved & Confirmed";
        $body = "Hi {$bk['client_name']}, your booking #{$bookingId} for {$bk['service_name']} with {$bk['stylist_name']} ({$bk['appointment_at']}) has been APPROVED.";
    } elseif ($eventType === 'cancelled_by_admin') {
        $subject = "Jen's Salon · Booking #{$bookingId} Cancelled (Payment & Schedule Notice)";
        $body = "Hi {$bk['client_name']}, your booking #{$bookingId} for {$bk['service_name']} ({$bk['appointment_at']}) was CANCELLED by salon admin. Payment status: " . strtoupper($bk['payment_status']) . " ({$amt}).";
    } elseif ($eventType === 'cancelled_by_client') {
        $subject = "Jen's Salon · Booking #{$bookingId} Cancelled";
        $body = "Hi {$bk['client_name']}, you cancelled booking #{$bookingId} ({$bk['service_name']} on {$bk['appointment_at']}).";
    } elseif ($eventType === 'completed') {
        $subject = "Jen's Salon · Booking #{$bookingId} Completed — Thank You!";
        $body = "Hi {$bk['client_name']}, your appointment #{$bookingId} ({$bk['service_name']} with {$bk['stylist_name']}) is now marked COMPLETED. Amount: {$amt} (" . strtoupper($bk['payment_status']) . ").";
    } elseif ($eventType === 'pending') {
        $subject = "Jen's Salon · Booking #{$bookingId} Status: Pending Review";
        $body = "Hi {$bk['client_name']}, your booking #{$bookingId} ({$bk['service_name']} on {$bk['appointment_at']}) is currently PENDING review.";
    } elseif ($eventType === 'payment_paid') {
        $subject = "Jen's Salon · Payment Receipt for Booking #{$bookingId} ({$amt})";
        $body = "Hi {$bk['client_name']}, we recorded your payment of {$amt} (" . strtoupper($bk['payment_method']) . ") for booking #{$bookingId}.";
    } elseif ($eventType === 'payment_reminder') {
        $subject = "Jen's Salon · Payment Notification for Booking #{$bookingId} ({$amt})";
        $body = "Hi {$bk['client_name']}, payment update for booking #{$bookingId}: {$amt} (" . strtoupper($bk['payment_status']) . " · " . strtoupper($bk['payment_method']) . ").";
    } elseif ($eventType === 'booking_received') {
        $subject = "Jen's Salon · Booking #{$bookingId} Request Received";
        $body = "Hi {$bk['client_name']}, we received your booking #{$bookingId} for {$bk['service_name']} with {$bk['stylist_name']} ({$bk['appointment_at']}). Amount: {$amt} (" . strtoupper($bk['payment_method']) . "). We will notify you once admin reviews it.";
    } else {
        $subject = "Jen's Salon · Update for Booking #{$bookingId}";
        $body = "Hi {$bk['client_name']}, there is an update on booking #{$bookingId} ({$bk['service_name']} on {$bk['appointment_at']}).";
    }
    if ($effectiveNote !== '') {
        $body .= " Note: {$effectiveNote}";
    }
    $ins = $pdo->prepare(
        "INSERT INTO booking_notifications (booking_id, recipient_email, event_type, subject, message_body, delivery_status, is_read)
         VALUES (?, ?, ?, ?, ?, 'pending', 0)"
    );
    $ins->execute([$bookingId, $recipient, $eventType, $subject, $body]);
    return [
        'notification_id' => (int) $pdo->lastInsertId(),
        'recipient_email' => $recipient,
        'subject' => $subject,
    ];
}

function defaultAppointmentTimes(): array
{
    return ['10:00 AM', '11:30 AM', '1:00 PM', '2:30 PM', '4:00 PM'];
}

function normalizeTimeLabel(string $rawTime): ?array
{
    $clean = preg_replace('/\s+/', ' ', strtoupper(trim($rawTime)));
    $dt = DateTimeImmutable::createFromFormat('!g:i A', $clean);
    if (!$dt || $dt->format('g:i A') !== $clean) {
        return null;
    }
    return ['label' => $dt->format('g:i A'), 'sql' => $dt->format('H:i:s'), 'minutes' => ((int) $dt->format('G')) * 60 + (int) $dt->format('i')];
}

function computeStylistSlots(PDO $pdo, string $dateStr, int $stylistId, bool $includeBookings = false): array
{
    $defaults = defaultAppointmentTimes();
    $slotMap = [];
    foreach ($defaults as $t) {
        $parsed = normalizeTimeLabel($t);
        $slotMap[$t] = [
            'time' => $t,
            'sql' => $parsed['sql'],
            'minutes' => $parsed['minutes'],
            'capacity' => 1,
            'is_extra' => false,
            'is_default' => true,
        ];
    }
    $customStmt = $pdo->prepare('SELECT slot_time, capacity, is_extra FROM booking_slots WHERE slot_date = ? AND stylist_id = ?');
    $customStmt->execute([$dateStr, $stylistId]);
    foreach ($customStmt->fetchAll() as $row) {
        $parsed = normalizeTimeLabel((string) $row['slot_time']);
        if (!$parsed) {
            continue;
        }
        $t = $parsed['label'];
        $cap = (int) $row['capacity'];
        $isDefault = in_array($t, $defaults, true);
        $slotMap[$t] = [
            'time' => $t,
            'sql' => $parsed['sql'],
            'minutes' => $parsed['minutes'],
            'capacity' => $cap,
            'is_extra' => ((bool) $row['is_extra']) || !$isDefault || $cap > 1,
            'is_default' => $isDefault,
        ];
    }
    usort($slotMap, static fn (array $a, array $b): int => $a['minutes'] <=> $b['minutes']);

    $bookingsStmt = $pdo->prepare(
        "SELECT b.id, b.client_name, b.client_email, b.status, b.appointment_at, s.name AS service_name
         FROM bookings b
         JOIN services s ON s.id = b.service_id
         WHERE b.stylist_id = ? AND DATE(b.appointment_at) = ? AND b.status <> 'cancelled'
         ORDER BY b.id ASC"
    );
    $bookingsStmt->execute([$stylistId, $dateStr]);
    $byTime = [];
    foreach ($bookingsStmt->fetchAll() as $b) {
        $timePart = substr((string) $b['appointment_at'], 11, 8);
        $byTime[$timePart][] = [
            'id' => (int) $b['id'],
            'client_name' => $b['client_name'],
            'client_email' => $b['client_email'],
            'status' => $b['status'],
            'service_name' => $b['service_name'],
        ];
    }

    $result = [];
    foreach ($slotMap as $entry) {
        $matched = $byTime[$entry['sql']] ?? [];
        $booked = count($matched);
        $cap = $entry['capacity'];
        $row = [
            'time' => $entry['time'],
            'capacity' => $cap,
            'booked' => $booked,
            'remaining' => max(0, $cap - $booked),
            'is_full' => $booked >= $cap,
            'is_extra' => $entry['is_extra'],
        ];
        if ($includeBookings) {
            $row['bookings'] = $matched;
        }
        $result[] = $row;
    }
    return $result;
}

function ensureGalleryTable(PDO $pdo): void
{
    static $checked = false;
    if ($checked) {
        return;
    }
    $checked = true;
    $pdo->exec(
        "CREATE TABLE IF NOT EXISTS gallery_items (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            title VARCHAR(160) NOT NULL,
            client_label VARCHAR(120) NOT NULL DEFAULT '',
            caption VARCHAR(500) NOT NULL DEFAULT '',
            image_url VARCHAR(500) NOT NULL,
            stored_file VARCHAR(120) NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_gallery_created (created_at, id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
    );
}

function ensureClientAccountsTable(PDO $pdo): void
{
    static $checked = false;
    if ($checked) {
        return;
    }
    $checked = true;
    $pdo->exec(
        "CREATE TABLE IF NOT EXISTS client_accounts (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            full_name VARCHAR(120) NOT NULL,
            email VARCHAR(190) NOT NULL,
            password_hash VARCHAR(255) NOT NULL,
            is_active TINYINT(1) NOT NULL DEFAULT 1,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uq_client_accounts_email (email)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
    );
}

// Repair stylist names that were imported once with a UTF-8/Latin-1 mismatch.
// This is intentionally idempotent so existing Railway databases are corrected
// on the next request without needing a manual SQL console migration.
function ensureStylistNames(PDO $pdo): void
{
    static $checked = false;
    if ($checked) {
        return;
    }
    $checked = true;

    $fixes = [
        ['jennet', 'Jennet CariÃ±o', 'Jennet Cariño'],
        ['gideon', 'Gideon CariÃ±o', 'Gideon Cariño'],
        ['shane', 'Shane CariÃ±o', 'Shane Cariño'],
    ];
    // Rebuild the values with escaped UTF-8 bytes to avoid source-file encoding
    // converting the repair strings a second time.
    $correctSuffix = "Cari\xC3\xB1o";
    $incorrectSuffix = "Cari\xC3\x83\xC2\xB1o";
    $fixes = [
        ['jennet', 'Jennet ' . $incorrectSuffix, 'Jennet ' . $correctSuffix],
        ['gideon', 'Gideon ' . $incorrectSuffix, 'Gideon ' . $correctSuffix],
        ['shane', 'Shane ' . $incorrectSuffix, 'Shane ' . $correctSuffix],
    ];
    $update = $pdo->prepare('UPDATE stylists SET name = ? WHERE slug = ? AND name = ?');
    foreach ($fixes as [$slug, $incorrect, $correct]) {
        $update->execute([$correct, $slug, $incorrect]);
    }
}

function requireMethod(string $expected): void
{
    if ($_SERVER['REQUEST_METHOD'] !== $expected) {
        header('Allow: ' . $expected);
        respond(405, ['error' => 'Method not allowed.']);
    }
}

function requireAdmin(): void
{
    global $route;
    if (empty($_SESSION['admin_id'])) {
        respond(401, ['error' => 'Please sign in as an administrator.']);
    }
    if (!empty($_SESSION['admin_must_change'])
        && !in_array($route ?? '', ['admin/session', 'admin/logout', 'admin/password'], true)) {
        respond(403, [
            'error' => 'Change the default admin password before using the dashboard.',
            'must_change_password' => true,
        ]);
    }
}

function requireCsrf(): void
{
    $token = $_SERVER['HTTP_X_CSRF_TOKEN'] ?? '';
    if (!isset($_SESSION['csrf_token']) || !is_string($token) || !hash_equals($_SESSION['csrf_token'], $token)) {
        respond(419, ['error' => 'Your session token expired. Refresh the page and try again.']);
    }
}

function dateTimeFromInput(mixed $date, mixed $time): string
{
    if (!is_string($date) || !preg_match('/^\d{4}-\d{2}-\d{2}$/', $date)) {
        respond(422, ['error' => 'Choose a valid appointment date.']);
    }
    $dateValue = DateTimeImmutable::createFromFormat('!Y-m-d', $date);
    if (!$dateValue || $dateValue->format('Y-m-d') !== $date || $date < date('Y-m-d')) {
        respond(422, ['error' => 'Appointment date must be today or later.']);
    }
    if (!is_string($time)) {
        respond(422, ['error' => 'Choose a valid appointment time.']);
    }
    $timeValue = DateTimeImmutable::createFromFormat('!g:i A', strtoupper($time));
    if (!$timeValue || $timeValue->format('g:i A') !== strtoupper($time)) {
        respond(422, ['error' => 'Choose a valid appointment time.']);
    }
    return $date . ' ' . $timeValue->format('H:i:s');
}

function parseReportCsv(PDO $pdo, string $path): array
{
    $headers = [
        'record_type', 'client_name', 'service_slug', 'stylist_slug', 'appointment_at',
        'quoted_amount', 'status', 'payment_status', 'paid_amount', 'sku', 'stock_quantity',
    ];
    $stream = fopen($path, 'rb');
    if ($stream === false) {
        return ['rows' => [], 'errors' => ['The uploaded CSV could not be read.']];
    }

    $fileHeaders = fgetcsv($stream, null, ',', '"', '');
    if ($fileHeaders === false) {
        fclose($stream);
        return ['rows' => [], 'errors' => ['The CSV file is empty.']];
    }
    $fileHeaders[0] = preg_replace('/^\xEF\xBB\xBF/', '', (string) $fileHeaders[0]);
    if ($fileHeaders !== $headers) {
        fclose($stream);
        return ['rows' => [], 'errors' => ['CSV headers do not match the provided import template.']];
    }

    $serviceStylists = [];
    $available = $pdo->query(
        'SELECT s.slug AS service_slug, s.id AS service_id, st.slug AS stylist_slug, st.id AS stylist_id
         FROM services s
         JOIN service_stylists ss ON ss.service_id = s.id
         JOIN stylists st ON st.id = ss.stylist_id
         WHERE s.is_active = 1 AND st.is_active = 1'
    )->fetchAll();
    foreach ($available as $pair) {
        $serviceStylists[$pair['service_slug'] . '|' . $pair['stylist_slug']] = [
            'service_id' => (int) $pair['service_id'],
            'stylist_id' => (int) $pair['stylist_id'],
        ];
    }

    $productQuery = $pdo->prepare('SELECT id FROM products WHERE sku = ? AND is_active = 1');
    $rows = [];
    $errors = [];
    $line = 1;
    while (($values = fgetcsv($stream, null, ',', '"', '')) !== false) {
        $line++;
        if ($values === [null] || (count($values) === 1 && trim((string) $values[0]) === '')) {
            continue;
        }
        if (count($rows) + count($errors) >= 1000) {
            $errors[] = 'CSV imports are limited to 1,000 data rows.';
            break;
        }
        if (count($values) !== count($headers)) {
            $errors[] = 'Row ' . $line . ': the number of columns does not match the template.';
            continue;
        }

        $record = array_combine($headers, array_map(
            static fn ($value): string => trim((string) $value),
            $values
        ));
        if ($record['record_type'] === 'inventory') {
            $quantity = filter_var($record['stock_quantity'], FILTER_VALIDATE_INT);
            if ($record['sku'] === '' || $quantity === false || $quantity < 0 || $quantity > 1000000) {
                $errors[] = 'Row ' . $line . ': inventory requires an existing SKU and a quantity from 0 to 1,000,000.';
                continue;
            }
            $productQuery->execute([$record['sku']]);
            $productId = $productQuery->fetchColumn();
            if (!$productId) {
                $errors[] = 'Row ' . $line . ': SKU "' . $record['sku'] . '" is not an active product.';
                continue;
            }
            $rows[] = ['type' => 'inventory', 'product_id' => (int) $productId, 'quantity' => $quantity];
            continue;
        }

        if ($record['record_type'] !== 'booking') {
            $errors[] = 'Row ' . $line . ': record_type must be "booking" or "inventory".';
            continue;
        }
        $pair = $serviceStylists[$record['service_slug'] . '|' . $record['stylist_slug']] ?? null;
        $appointment = DateTimeImmutable::createFromFormat('!Y-m-d H:i:s', $record['appointment_at']);
        $dateErrors = DateTimeImmutable::getLastErrors();
        $validAppointment = $appointment !== false
            && ($dateErrors === false || ($dateErrors['warning_count'] === 0 && $dateErrors['error_count'] === 0))
            && $appointment->format('Y-m-d H:i:s') === $record['appointment_at'];
        $quotedAmount = $record['quoted_amount'];
        $paymentStatus = $record['payment_status'];
        $paidAmount = $record['paid_amount'];
        $validPaidAmount = $paymentStatus === 'unpaid'
            ? $paidAmount === '' || (is_numeric($paidAmount) && (float) $paidAmount === 0.0)
            : is_numeric($paidAmount) && (float) $paidAmount >= 0 && (float) $paidAmount <= 10000000;
        if ($record['client_name'] === '' || mb_strlen($record['client_name'], 'UTF-8') > 120
            || !$pair || !$validAppointment || !is_numeric($quotedAmount) || (float) $quotedAmount < 0
            || (float) $quotedAmount > 10000000
            || !in_array($record['status'], ['pending', 'confirmed', 'completed', 'cancelled'], true)
            || !in_array($paymentStatus, ['unpaid', 'paid'], true) || !$validPaidAmount) {
            $errors[] = 'Row ' . $line . ': booking details are invalid; check the client, service/stylist, date, amounts, and statuses.';
            continue;
        }
        $rows[] = [
            'type' => 'booking',
            'client_name' => $record['client_name'],
            'service_id' => $pair['service_id'],
            'stylist_id' => $pair['stylist_id'],
            'appointment_at' => $record['appointment_at'],
            'quoted_amount' => number_format((float) $quotedAmount, 2, '.', ''),
            'status' => $record['status'],
            'payment_status' => $paymentStatus,
            'paid_amount' => $paymentStatus === 'paid' ? number_format((float) $paidAmount, 2, '.', '') : null,
        ];
    }
    fclose($stream);
    return ['rows' => $rows, 'errors' => $errors];
}

$route = trim((string) ($_GET['route'] ?? ''), '/');
$method = $_SERVER['REQUEST_METHOD'];

try {
    $pdo = database($config);
    ensureStylistNames($pdo);

    if ($route === 'health' && $method === 'GET') {
        respond(200, ['ok' => true, 'service' => 'Jen\'s Salon API']);
    }

    if ($route === 'services' && $method === 'GET') {
        $services = $pdo->query(
            'SELECT s.slug, s.name, s.category, s.description, s.price,
                    GROUP_CONCAT(st.slug ORDER BY st.name SEPARATOR \',\') AS stylist_slugs
             FROM services s
             LEFT JOIN service_stylists ss ON ss.service_id = s.id
             LEFT JOIN stylists st ON st.id = ss.stylist_id
             WHERE s.is_active = 1
             GROUP BY s.id
             ORDER BY s.sort_order, s.name'
        )->fetchAll();
        foreach ($services as &$service) {
            $service['price'] = (float) $service['price'];
            $service['stylists'] = $service['stylist_slugs'] === null || $service['stylist_slugs'] === ''
                ? [] : explode(',', $service['stylist_slugs']);
            unset($service['stylist_slugs']);
        }
        unset($service);
        respond(200, ['services' => $services]);
    }

    if ($route === 'stylists' && $method === 'GET') {
        $stylists = $pdo->query(
            'SELECT slug, name, role FROM stylists WHERE is_active = 1 ORDER BY sort_order, name'
        )->fetchAll();
        respond(200, ['stylists' => $stylists]);
    }

    if ($route === 'slots/availability' && in_array($method, ['GET', 'POST'], true)) {
        ensureBookingExtrasSchema($pdo);
        $data = $method === 'POST' ? requestData() : $_GET;
        $dateStr = trim((string) ($data['date'] ?? date('Y-m-d')));
        $stylistSlug = trim((string) ($data['stylist'] ?? ''));
        $dateObj = DateTimeImmutable::createFromFormat('!Y-m-d', $dateStr);
        if (!$dateObj || $dateObj->format('Y-m-d') !== $dateStr) {
            respond(422, ['error' => 'Choose a valid date.']);
        }
        if ($stylistSlug === '') {
            $slots = array_map(static fn (string $t): array => [
                'time' => $t, 'capacity' => 1, 'booked' => 0, 'remaining' => 1, 'is_full' => false, 'is_extra' => false,
            ], defaultAppointmentTimes());
            respond(200, ['date' => $dateStr, 'stylist' => '', 'slots' => $slots, 'all_full' => false]);
        }
        $stStmt = $pdo->prepare('SELECT id FROM stylists WHERE slug = ? AND is_active = 1');
        $stStmt->execute([$stylistSlug]);
        $stylistId = $stStmt->fetchColumn();
        if (!$stylistId) {
            respond(404, ['error' => 'Stylist not found.']);
        }
        $slots = computeStylistSlots($pdo, $dateStr, (int) $stylistId, false);
        $allFull = count($slots) > 0 && count(array_filter($slots, static fn (array $s): bool => !$s['is_full'])) === 0;
        respond(200, ['date' => $dateStr, 'stylist' => $stylistSlug, 'slots' => $slots, 'all_full' => $allFull]);
    }

    if ($route === 'bookings' && $method === 'POST') {
        ensureBookingExtrasSchema($pdo);
        $data = requestData();
        $name = trim((string) ($data['client_name'] ?? ''));
        $clientEmail = strtolower(trim((string) ($data['client_email'] ?? '')));
        $clientAccountId = null;
        if (!empty($_SESSION['client_account_id'])) {
            $acctStmt = $pdo->prepare('SELECT id, email FROM client_accounts WHERE id = ? AND is_active = 1');
            $acctStmt->execute([(int) $_SESSION['client_account_id']]);
            $acctRow = $acctStmt->fetch();
            if ($acctRow) {
                $clientAccountId = (int) $acctRow['id'];
                if ($clientEmail === '') {
                    $clientEmail = strtolower((string) $acctRow['email']);
                }
            }
        }
        if ($clientEmail !== '' && $clientAccountId === null) {
            $acctLookup = $pdo->prepare('SELECT id FROM client_accounts WHERE LOWER(email) = ? AND is_active = 1 LIMIT 1');
            $acctLookup->execute([$clientEmail]);
            $foundAcct = $acctLookup->fetchColumn();
            if ($foundAcct) {
                $clientAccountId = (int) $foundAcct;
            }
        }
        $serviceSlug = $data['service'] ?? null;
        $stylistSlug = $data['stylist'] ?? null;
        $paymentMethod = strtolower(trim((string) ($data['payment_method'] ?? 'cash')));
        $appointmentAt = dateTimeFromInput($data['appointment_date'] ?? null, $data['appointment_time'] ?? null);
        $normTime = normalizeTimeLabel((string) ($data['appointment_time'] ?? ''));
        if ($name === '' || !preg_match('~^.{1,120}$~us', $name) || !is_string($serviceSlug) || !is_string($stylistSlug)) {
            respond(422, ['error' => 'Enter your name and choose a service and stylist.']);
        }
        if ($clientEmail === '' || strlen($clientEmail) > 190 || !filter_var($clientEmail, FILTER_VALIDATE_EMAIL)) {
            respond(422, ['error' => 'Enter your official email address so we can send approval and payment notifications.']);
        }
        if (!in_array($paymentMethod, ['cash', 'gcash'], true)) {
            respond(422, ['error' => 'Choose a valid payment method (Cash or GCash).']);
        }
        $serviceQuery = $pdo->prepare(
            'SELECT s.id, s.price, st.id AS stylist_id FROM services s
             JOIN service_stylists ss ON ss.service_id = s.id
             JOIN stylists st ON st.id = ss.stylist_id
             WHERE s.slug = ? AND s.is_active = 1 AND st.slug = ? AND st.is_active = 1'
        );
        $serviceQuery->execute([$serviceSlug, $stylistSlug]);
        $service = $serviceQuery->fetch();
        if (!$service) {
            respond(422, ['error' => 'That service and stylist combination is not available. Refresh the page and try again.']);
        }

        $dateStr = (string) $data['appointment_date'];
        $stylistId = (int) $service['stylist_id'];
        $normLabel = $normTime ? $normTime['label'] : '';
        $capStmt = $pdo->prepare('SELECT capacity FROM booking_slots WHERE slot_date = ? AND stylist_id = ? AND slot_time = ?');
        $capStmt->execute([$dateStr, $stylistId, $normLabel]);
        $capRow = $capStmt->fetchColumn();
        if ($capRow === false) {
            if (!in_array($normLabel, defaultAppointmentTimes(), true)) {
                respond(422, ['error' => 'That time slot is not available.']);
            }
            $slotCapacity = 1;
        } else {
            $slotCapacity = (int) $capRow;
        }
        $bookedStmt = $pdo->prepare("SELECT COUNT(*) FROM bookings WHERE stylist_id = ? AND appointment_at = ? AND status <> 'cancelled'");
        $bookedStmt->execute([$stylistId, $appointmentAt]);
        if ((int) $bookedStmt->fetchColumn() >= $slotCapacity) {
            respond(409, ['error' => 'This time slot is full for the selected stylist. Please choose another time or date.']);
        }

        $insert = $pdo->prepare(
            'INSERT INTO bookings (client_name, client_email, client_account_id, service_id, stylist_id, appointment_at, quoted_amount, payment_method, reward_requested)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        $insert->execute([
            $name,
            $clientEmail,
            $clientAccountId,
            $service['id'],
            $stylistId,
            $appointmentAt,
            $service['price'],
            $paymentMethod,
            !empty($data['reward_requested']) ? 1 : 0,
        ]);
        $bookingId = (int) $pdo->lastInsertId();
        $notif = insertBookingNotification($pdo, $bookingId, 'booking_received');
        respond(201, [
            'message' => 'Your appointment request was sent to the salon.',
            'booking_id' => $bookingId,
            'notification_id' => $notif ? $notif['notification_id'] : null,
            'client_email' => $clientEmail,
            'status' => 'pending',
            'payment_method' => $paymentMethod,
        ]);
    }

    if ($route === 'admin/session' && $method === 'GET') {
        if (empty($_SESSION['csrf_token'])) {
            $_SESSION['csrf_token'] = bin2hex(random_bytes(32));
        }
        respond(200, [
            'authenticated' => !empty($_SESSION['admin_id']),
            'csrf_token' => $_SESSION['csrf_token'],
            'must_change_password' => !empty($_SESSION['admin_must_change']),
        ]);
    }

    if ($route === 'admin/login' && $method === 'POST') {
        requireCsrf();
        $data = requestData();
        $username = trim((string) ($data['username'] ?? ''));
        $password = $data['password'] ?? '';
        if ($username === '' || !is_string($password)) {
            respond(422, ['error' => 'Enter a username and password.']);
        }
        $query = $pdo->prepare('SELECT id, password_hash FROM admins WHERE username = ? AND is_active = 1');
        $query->execute([$username]);
        $admin = $query->fetch();
        if (!$admin || !password_verify($password, $admin['password_hash'])) {
            usleep(250000);
            respond(401, ['error' => 'Incorrect username or password.']);
        }
        session_regenerate_id(true);
        $_SESSION['admin_id'] = (int) $admin['id'];
        $_SESSION['admin_must_change'] = adminNeedsPasswordChange((string) $admin['password_hash']);
        $_SESSION['csrf_token'] = bin2hex(random_bytes(32));
        respond(200, [
            'message' => 'Signed in.',
            'csrf_token' => $_SESSION['csrf_token'],
            'must_change_password' => !empty($_SESSION['admin_must_change']),
        ]);
    }

    if ($route === 'admin/logout' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        $_SESSION = [];
        session_regenerate_id(true);
        $_SESSION['csrf_token'] = bin2hex(random_bytes(32));
        respond(200, ['message' => 'Signed out.']);
    }

    if ($route === 'admin/password' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        $data = requestData();
        $currentPassword = $data['current_password'] ?? '';
        $newPassword = $data['new_password'] ?? '';
        if (!is_string($currentPassword) || !is_string($newPassword) || strlen($newPassword) < 8 || strlen($newPassword) > 200) {
            respond(422, ['error' => 'New password must contain at least 8 characters.']);
        }
        $query = $pdo->prepare('SELECT password_hash FROM admins WHERE id = ?');
        $query->execute([$_SESSION['admin_id']]);
        $admin = $query->fetch();
        if (!$admin || !password_verify($currentPassword, $admin['password_hash'])) {
            respond(422, ['error' => 'Current password is incorrect.']);
        }
        if ($newPassword === '1234' || $newPassword === $currentPassword) {
            respond(422, ['error' => 'Choose a new password that is different from the current one and not 1234.']);
        }
        $update = $pdo->prepare('UPDATE admins SET password_hash = ? WHERE id = ?');
        $update->execute([password_hash($newPassword, PASSWORD_DEFAULT), $_SESSION['admin_id']]);
        unset($_SESSION['admin_must_change']);
        respond(200, ['message' => 'Password updated.']);
    }

    if ($route === 'admin/summary' && $method === 'GET') {
        requireAdmin();
        $summary = $pdo->query(
            'SELECT
                (SELECT COUNT(*) FROM bookings WHERE DATE(appointment_at) = CURDATE() AND status <> \'cancelled\') AS bookings_today,
                (SELECT COUNT(*) FROM bookings WHERE status = \'pending\') AS pending_bookings,
                (SELECT COALESCE(SUM(paid_amount), 0) FROM bookings WHERE payment_status = \'paid\' AND status <> \'cancelled\' AND DATE(paid_at) = CURDATE()) AS income_today,
                (SELECT COALESCE(SUM(paid_amount), 0) FROM bookings WHERE payment_status = \'paid\' AND status <> \'cancelled\' AND YEAR(paid_at) = YEAR(CURDATE()) AND MONTH(paid_at) = MONTH(CURDATE())) AS income_month'
        )->fetch();
        foreach ($summary as $key => $value) {
            $summary[$key] = (float) $value;
        }
        respond(200, $summary);
    }

    if ($route === 'admin/report-data' && $method === 'GET') {
        requireAdmin();
        $summary = $pdo->query(
            'SELECT
                (SELECT COUNT(*) FROM bookings WHERE status <> \'cancelled\') AS bookings_total,
                (SELECT COUNT(*) FROM bookings WHERE payment_status = \'paid\' AND status <> \'cancelled\') AS paid_bookings,
                (SELECT COALESCE(SUM(paid_amount), 0) FROM bookings WHERE payment_status = \'paid\' AND status <> \'cancelled\') AS income_total'
        )->fetch();
        foreach ($summary as $key => $value) {
            $summary[$key] = (float) $value;
        }
        ensureBookingPaymentMethodColumn($pdo);
        $bookings = $pdo->query(
            'SELECT b.id, b.client_name, s.name AS service_name, st.name AS stylist_name,
                    b.appointment_at, b.quoted_amount, b.paid_amount, b.status, b.payment_status, b.payment_method
             FROM bookings b
             JOIN services s ON s.id = b.service_id
             JOIN stylists st ON st.id = b.stylist_id
             ORDER BY b.appointment_at DESC, b.id DESC'
        )->fetchAll();
        foreach ($bookings as &$booking) {
            $booking['id'] = (int) $booking['id'];
            $booking['quoted_amount'] = (float) $booking['quoted_amount'];
            $booking['paid_amount'] = $booking['paid_amount'] === null ? null : (float) $booking['paid_amount'];
        }
        unset($booking);
        $products = $pdo->query(
            'SELECT name, sku, stock_quantity, low_stock_threshold, reminder
             FROM products WHERE is_active = 1 ORDER BY name'
        )->fetchAll();
        foreach ($products as &$product) {
            $product['stock_quantity'] = (int) $product['stock_quantity'];
            $product['low_stock_threshold'] = (int) $product['low_stock_threshold'];
        }
        unset($product);
        respond(200, ['summary' => $summary, 'bookings' => $bookings, 'products' => $products]);
    }

    if ($route === 'admin/bookings' && $method === 'GET') {
        requireAdmin();
        ensureBookingExtrasSchema($pdo);
        $bookings = $pdo->query(
            'SELECT b.id, b.client_name, b.client_email, s.name AS service_name, st.name AS stylist_name,
                    b.appointment_at, b.quoted_amount, b.paid_amount, b.status,
                    b.payment_status, b.payment_method, b.reward_requested,
                    b.status_note, b.cancelled_by, b.approved_at, b.cancelled_at, b.created_at
             FROM bookings b
             JOIN services s ON s.id = b.service_id
             JOIN stylists st ON st.id = b.stylist_id
             ORDER BY b.created_at DESC, b.id DESC
             LIMIT 100'
        )->fetchAll();
        $notifStmt = $pdo->prepare('SELECT event_type, delivery_status, error_message, sent_at, created_at FROM booking_notifications WHERE booking_id = ? ORDER BY created_at DESC, id DESC LIMIT 1');
        foreach ($bookings as &$booking) {
            $booking['id'] = (int) $booking['id'];
            $booking['quoted_amount'] = (float) $booking['quoted_amount'];
            $booking['paid_amount'] = $booking['paid_amount'] === null ? null : (float) $booking['paid_amount'];
            $booking['reward_requested'] = (bool) $booking['reward_requested'];
            $notifStmt->execute([$booking['id']]);
            $lastNotif = $notifStmt->fetch();
            $booking['last_notification'] = $lastNotif ?: null;
        }
        unset($booking);
        respond(200, ['bookings' => $bookings]);
    }

    if ($route === 'admin/bookings/update' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        ensureBookingExtrasSchema($pdo);
        $data = requestData();
        $id = filter_var($data['id'] ?? null, FILTER_VALIDATE_INT);
        $status = $data['status'] ?? null;
        $paymentStatus = $data['payment_status'] ?? null;
        $amount = $data['paid_amount'] ?? null;
        $hasNote = array_key_exists('status_note', $data);
        $statusNote = mb_substr(trim((string) ($data['status_note'] ?? '')), 0, 300, 'UTF-8');
        $hasEmail = array_key_exists('client_email', $data);
        $clientEmail = strtolower(trim((string) ($data['client_email'] ?? '')));
        if (!$id || !in_array($status, ['pending', 'confirmed', 'completed', 'cancelled'], true)
            || !in_array($paymentStatus, ['unpaid', 'paid'], true)) {
            respond(422, ['error' => 'Booking update is invalid.']);
        }
        if ($hasEmail && $clientEmail !== '' && (strlen($clientEmail) > 190 || !filter_var($clientEmail, FILTER_VALIDATE_EMAIL))) {
            respond(422, ['error' => 'Enter a valid client email address.']);
        }
        if ($paymentStatus === 'paid') {
            if (!is_numeric($amount) || (float) $amount < 0 || (float) $amount > 10000000) {
                respond(422, ['error' => 'Enter a valid collected amount.']);
            }
            $paidAmount = number_format((float) $amount, 2, '.', '');
        } else {
            $paidAmount = null;
        }
        $prevStmt = $pdo->prepare('SELECT status, payment_status, client_email, status_note FROM bookings WHERE id = ?');
        $prevStmt->execute([$id]);
        $prev = $prevStmt->fetch();
        if (!$prev) {
            respond(404, ['error' => 'Booking not found.']);
        }
        $effectiveNote = $hasNote ? $statusNote : (string) $prev['status_note'];
        $effectiveEmail = ($hasEmail && $clientEmail !== '') ? $clientEmail : (string) $prev['client_email'];
        $update = $pdo->prepare(
            "UPDATE bookings
             SET status = ?, payment_status = ?, paid_amount = ?,
                 paid_at = CASE WHEN ? = 'paid' THEN COALESCE(paid_at, NOW()) ELSE NULL END,
                 status_note = ?,
                 client_email = ?,
                 approved_at = CASE WHEN ? = 'confirmed' THEN COALESCE(approved_at, NOW()) ELSE approved_at END,
                 cancelled_by = CASE WHEN ? = 'cancelled' THEN COALESCE(cancelled_by, 'admin') ELSE NULL END,
                 cancelled_at = CASE WHEN ? = 'cancelled' THEN COALESCE(cancelled_at, NOW()) ELSE NULL END
             WHERE id = ?"
        );
        $update->execute([$status, $paymentStatus, $paidAmount, $paymentStatus, $effectiveNote, $effectiveEmail, $status, $status, $status, $id]);
        $statusNotifId = null;
        $paymentNotifId = null;
        if ($prev['status'] !== $status) {
            $statusEvent = $status === 'confirmed'
                ? 'approved'
                : ($status === 'cancelled'
                    ? 'cancelled_by_admin'
                    : ($status === 'completed' ? 'completed' : 'pending'));
            $statusNotif = insertBookingNotification($pdo, (int) $id, $statusEvent, $effectiveNote);
            $statusNotifId = $statusNotif ? $statusNotif['notification_id'] : null;
        }
        if ($prev['payment_status'] !== $paymentStatus && $paymentStatus === 'paid') {
            $paymentNotif = insertBookingNotification($pdo, (int) $id, 'payment_paid', $effectiveNote);
            $paymentNotifId = $paymentNotif ? $paymentNotif['notification_id'] : null;
        }
        respond(200, [
            'message' => 'Booking updated.',
            'booking_id' => $id,
            'status' => $status,
            'payment_status' => $paymentStatus,
            'client_email' => $effectiveEmail,
            'status_changed' => $prev['status'] !== $status,
            'payment_changed' => $prev['payment_status'] !== $paymentStatus,
            'status_notification_id' => $statusNotifId,
            'payment_notification_id' => $paymentNotifId,
        ]);
    }

    if ($route === 'admin/bookings/notify' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        ensureBookingExtrasSchema($pdo);
        $data = requestData();
        $id = filter_var($data['booking_id'] ?? null, FILTER_VALIDATE_INT);
        $eventType = trim((string) ($data['event_type'] ?? ''));
        $note = mb_substr(trim((string) ($data['note'] ?? '')), 0, 300, 'UTF-8');
        $allowedEvents = ['pending', 'approved', 'completed', 'cancelled_by_admin', 'payment_paid', 'payment_reminder', 'custom_update'];
        if (!$id || !in_array($eventType, $allowedEvents, true)) {
            respond(422, ['error' => 'Invalid booking notification request.']);
        }
        $notif = insertBookingNotification($pdo, (int) $id, $eventType, $note);
        if (!$notif) {
            respond(404, ['error' => 'Booking not found.']);
        }
        respond(201, [
            'notification_id' => $notif['notification_id'],
            'booking_id' => $id,
            'recipient_email' => $notif['recipient_email'],
            'event_type' => $eventType,
            'subject' => $notif['subject'],
            'message' => 'Client portal notification saved.',
        ]);
    }

    if ($route === 'admin/slots' && in_array($method, ['GET', 'POST'], true)) {
        requireAdmin();
        ensureBookingExtrasSchema($pdo);
        $data = $method === 'POST' ? requestData() : $_GET;
        $dateStr = trim((string) ($data['date'] ?? date('Y-m-d')));
        $dateObj = DateTimeImmutable::createFromFormat('!Y-m-d', $dateStr);
        if (!$dateObj || $dateObj->format('Y-m-d') !== $dateStr) {
            respond(422, ['error' => 'Choose a valid date.']);
        }
        $stylists = $pdo->query('SELECT id, slug, name, role FROM stylists WHERE is_active = 1 ORDER BY sort_order, name')->fetchAll();
        $out = [];
        foreach ($stylists as $st) {
            $out[] = [
                'slug' => $st['slug'],
                'name' => $st['name'],
                'role' => $st['role'],
                'slots' => computeStylistSlots($pdo, $dateStr, (int) $st['id'], true),
            ];
        }
        respond(200, ['date' => $dateStr, 'stylists' => $out]);
    }

    if ($route === 'admin/slots/add' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        ensureBookingExtrasSchema($pdo);
        $data = requestData();
        $dateStr = trim((string) ($data['date'] ?? ''));
        $stylistSlug = trim((string) ($data['stylist'] ?? ''));
        $parsedTime = normalizeTimeLabel((string) ($data['time'] ?? ''));
        $addCap = filter_var($data['add_capacity'] ?? 1, FILTER_VALIDATE_INT);
        $dateObj = DateTimeImmutable::createFromFormat('!Y-m-d', $dateStr);
        if (!$dateObj || $dateObj->format('Y-m-d') !== $dateStr || $dateStr < date('Y-m-d')) {
            respond(422, ['error' => 'Slot date must be today or later.']);
        }
        if (!$parsedTime) {
            respond(422, ['error' => 'Enter time in 12-hour format like 5:30 PM.']);
        }
        if ($addCap === false || $addCap < 1 || $addCap > 20) {
            respond(422, ['error' => 'Extra slot count must be between 1 and 20.']);
        }
        $stStmt = $pdo->prepare('SELECT id FROM stylists WHERE slug = ? AND is_active = 1');
        $stStmt->execute([$stylistSlug]);
        $stylistId = $stStmt->fetchColumn();
        if (!$stylistId) {
            respond(404, ['error' => 'Choose a valid stylist.']);
        }
        $normLabel = $parsedTime['label'];
        $baseCap = in_array($normLabel, defaultAppointmentTimes(), true) ? 1 : 0;
        $upsert = $pdo->prepare(
            'INSERT INTO booking_slots (slot_date, slot_time, stylist_id, capacity, is_extra)
             VALUES (?, ?, ?, ?, 1)
             ON DUPLICATE KEY UPDATE capacity = LEAST(50, capacity + VALUES(capacity)), is_extra = 1'
        );
        $initCap = min(50, $baseCap + $addCap);
        $upsert->execute([$dateStr, $normLabel, (int) $stylistId, $initCap]);
        $capRead = $pdo->prepare('SELECT capacity FROM booking_slots WHERE slot_date = ? AND slot_time = ? AND stylist_id = ?');
        $capRead->execute([$dateStr, $normLabel, (int) $stylistId]);
        $newCap = (int) $capRead->fetchColumn();
        respond(200, [
            'message' => "Extra slot added ({$normLabel}, capacity {$newCap}).",
            'slot' => ['date' => $dateStr, 'stylist' => $stylistSlug, 'time' => $normLabel, 'capacity' => $newCap, 'is_extra' => true],
        ]);
    }

    if ($route === 'admin/slots/capacity' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        ensureBookingExtrasSchema($pdo);
        $data = requestData();
        $dateStr = trim((string) ($data['date'] ?? ''));
        $stylistSlug = trim((string) ($data['stylist'] ?? ''));
        $parsedTime = normalizeTimeLabel((string) ($data['time'] ?? ''));
        $cap = filter_var($data['capacity'] ?? null, FILTER_VALIDATE_INT);
        $dateObj = DateTimeImmutable::createFromFormat('!Y-m-d', $dateStr);
        if (!$dateObj || $dateObj->format('Y-m-d') !== $dateStr) {
            respond(422, ['error' => 'Choose a valid date.']);
        }
        if (!$parsedTime) {
            respond(422, ['error' => 'Enter a valid time slot.']);
        }
        if ($cap === false || $cap < 0 || $cap > 50) {
            respond(422, ['error' => 'Capacity must be between 0 and 50.']);
        }
        $stStmt = $pdo->prepare('SELECT id FROM stylists WHERE slug = ? AND is_active = 1');
        $stStmt->execute([$stylistSlug]);
        $stylistId = $stStmt->fetchColumn();
        if (!$stylistId) {
            respond(404, ['error' => 'Choose a valid stylist.']);
        }
        $normLabel = $parsedTime['label'];
        $isExtra = ($cap > 1 || !in_array($normLabel, defaultAppointmentTimes(), true)) ? 1 : 0;
        $upsert = $pdo->prepare(
            'INSERT INTO booking_slots (slot_date, slot_time, stylist_id, capacity, is_extra)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE capacity = VALUES(capacity), is_extra = VALUES(is_extra)'
        );
        $upsert->execute([$dateStr, $normLabel, (int) $stylistId, $cap, $isExtra]);
        respond(200, ['message' => 'Slot capacity updated.', 'capacity' => $cap]);
    }

    if ($route === 'admin/products' && $method === 'GET') {
        requireAdmin();
        $products = $pdo->query(
            'SELECT id, name, sku, stock_quantity, low_stock_threshold, reminder
             FROM products WHERE is_active = 1 ORDER BY name'
        )->fetchAll();
        foreach ($products as &$product) {
            $product['id'] = (int) $product['id'];
            $product['stock_quantity'] = (int) $product['stock_quantity'];
            $product['low_stock_threshold'] = (int) $product['low_stock_threshold'];
        }
        unset($product);
        respond(200, ['products' => $products]);
    }

    if ($route === 'admin/products' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        $data = requestData();
        $name = trim((string) ($data['name'] ?? ''));
        $sku = strtoupper(trim((string) ($data['sku'] ?? '')));
        $quantity = filter_var($data['stock_quantity'] ?? 0, FILTER_VALIDATE_INT);
        $threshold = filter_var($data['low_stock_threshold'] ?? 5, FILTER_VALIDATE_INT);
        $reminder = trim((string) ($data['reminder'] ?? ''));
        if ($reminder === '') {
            $reminder = 'Restock when stock reaches the low-stock threshold.';
        }
        if (strlen($name) < 1 || strlen($name) > 160) {
            respond(422, ['error' => 'Enter a product name (1 to 160 characters).']);
        }
        if (strlen($sku) < 1 || strlen($sku) > 80) {
            respond(422, ['error' => 'Enter a product SKU (1 to 80 characters).']);
        }
        if ($quantity === false || $quantity < 0 || $quantity > 1000000) {
            respond(422, ['error' => 'Enter a valid non-negative stock quantity.']);
        }
        if ($threshold === false || $threshold < 0 || $threshold > 1000000) {
            respond(422, ['error' => 'Enter a valid non-negative low-stock threshold.']);
        }
        if (strlen($reminder) > 255) {
            respond(422, ['error' => 'Reminder must be 255 characters or fewer.']);
        }

        $existingStmt = $pdo->prepare('SELECT id, is_active FROM products WHERE sku = ?');
        $existingStmt->execute([$sku]);
        $existing = $existingStmt->fetch();
        if ($existing) {
            if ((int) $existing['is_active'] === 1) {
                respond(409, ['error' => 'A product with that SKU already exists.']);
            }
            $productId = (int) $existing['id'];
            $reactivate = $pdo->prepare(
                'UPDATE products SET name = ?, stock_quantity = ?, low_stock_threshold = ?, reminder = ?, is_active = 1 WHERE id = ?'
            );
            $reactivate->execute([$name, $quantity, $threshold, $reminder, $productId]);
        } else {
            try {
                $insert = $pdo->prepare(
                    'INSERT INTO products (name, sku, stock_quantity, low_stock_threshold, reminder, is_active)
                     VALUES (?, ?, ?, ?, ?, 1)'
                );
                $insert->execute([$name, $sku, $quantity, $threshold, $reminder]);
                $productId = (int) $pdo->lastInsertId();
            } catch (PDOException $error) {
                if ($error->getCode() === '23000') {
                    respond(409, ['error' => 'A product with that SKU already exists.']);
                }
                throw $error;
            }
        }

        respond(201, [
            'message' => 'Product added to inventory.',
            'product' => [
                'id' => $productId,
                'name' => $name,
                'sku' => $sku,
                'stock_quantity' => $quantity,
                'low_stock_threshold' => $threshold,
                'reminder' => $reminder,
            ],
        ]);
    }

    if ($route === 'admin/products/stock' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        $data = requestData();
        $id = filter_var($data['id'] ?? null, FILTER_VALIDATE_INT);
        $quantity = filter_var($data['stock_quantity'] ?? null, FILTER_VALIDATE_INT);
        if (!$id || $quantity === false || $quantity < 0 || $quantity > 1000000) {
            respond(422, ['error' => 'Enter a valid non-negative stock quantity.']);
        }
        $update = $pdo->prepare('UPDATE products SET stock_quantity = ? WHERE id = ? AND is_active = 1');
        $update->execute([$quantity, $id]);
        if ($update->rowCount() === 0) {
            $exists = $pdo->prepare('SELECT id FROM products WHERE id = ? AND is_active = 1');
            $exists->execute([$id]);
            if (!$exists->fetch()) {
                respond(404, ['error' => 'Product not found.']);
            }
        }
        respond(200, ['message' => 'Stock quantity updated.']);
    }

    if ($route === 'admin/reports' && $method === 'GET') {
        requireAdmin();
        $reports = $pdo->query(
            'SELECT id, original_name, extension, file_size, uploaded_at, imported_at
             FROM admin_reports ORDER BY uploaded_at DESC, id DESC'
        )->fetchAll();
        foreach ($reports as &$report) {
            $report['id'] = (int) $report['id'];
            $report['file_size'] = (int) $report['file_size'];
        }
        unset($report);
        respond(200, ['reports' => $reports]);
    }

    if ($route === 'admin/reports/download' && $method === 'GET') {
        requireAdmin();
        $id = filter_var($_GET['id'] ?? null, FILTER_VALIDATE_INT);
        if (!$id) {
            respond(422, ['error' => 'Choose a valid uploaded report.']);
        }
        $query = $pdo->prepare('SELECT original_name, stored_name, extension FROM admin_reports WHERE id = ?');
        $query->execute([$id]);
        $report = $query->fetch();
        if (!$report) {
            respond(404, ['error' => 'Uploaded report not found.']);
        }
        $path = __DIR__ . DIRECTORY_SEPARATOR . 'private-reports' . DIRECTORY_SEPARATOR . $report['stored_name'];
        if (!is_file($path) || !is_readable($path)) {
            respond(404, ['error' => 'The stored report file is unavailable.']);
        }
        $contentTypes = [
            'csv' => 'text/csv; charset=utf-8',
            'doc' => 'application/msword',
            'docx' => 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'pdf' => 'application/pdf',
            'xls' => 'application/vnd.ms-excel',
            'xlsx' => 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        ];
        $fallbackName = preg_replace('/[^A-Za-z0-9._-]/', '_', $report['original_name']) ?: 'report.' . $report['extension'];
        header('Content-Type: ' . $contentTypes[$report['extension']]);
        header('Content-Disposition: attachment; filename="' . $fallbackName . '"; filename*=UTF-8\'\'' . rawurlencode($report['original_name']));
        header('X-Content-Type-Options: nosniff');
        header('Content-Length: ' . filesize($path));
        readfile($path);
        exit;
    }

    if ($route === 'admin/reports/upload' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        $file = $_FILES['report'] ?? null;
        if (!is_array($file) || !isset($file['error'], $file['tmp_name'], $file['name'], $file['size'])) {
            respond(422, ['error' => 'Choose a report file to upload.']);
        }
        if ($file['error'] !== UPLOAD_ERR_OK || !is_uploaded_file($file['tmp_name'])) {
            respond(422, ['error' => 'The report upload did not complete. Try the upload again.']);
        }
        if ((int) $file['size'] < 1 || (int) $file['size'] > 10 * 1024 * 1024) {
            respond(413, ['error' => 'Report files must be smaller than 10 MB.']);
        }
        $originalName = basename(str_replace('\\', '/', (string) $file['name']));
        $originalName = mb_substr(preg_replace('/[\x00-\x1F\x7F]/u', '', $originalName) ?: 'report', 0, 255, 'UTF-8');
        $extension = strtolower(pathinfo($originalName, PATHINFO_EXTENSION));
        $allowedExtensions = ['csv', 'doc', 'docx', 'pdf', 'xls', 'xlsx'];
        if (!in_array($extension, $allowedExtensions, true)) {
            respond(415, ['error' => 'Upload a Word, PDF, or Excel report.']);
        }
        $signature = file_get_contents($file['tmp_name'], false, null, 0, 8);
        $validSignature = match ($extension) {
            'pdf' => is_string($signature) && str_starts_with($signature, '%PDF-'),
            'docx', 'xlsx' => is_string($signature) && str_starts_with($signature, "PK\x03\x04"),
            'doc', 'xls' => is_string($signature) && str_starts_with($signature, "\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1"),
            'csv' => is_string($signature) && !str_contains($signature, "\0"),
        };
        if (!$validSignature) {
            respond(415, ['error' => 'The file contents do not match the selected report format.']);
        }
        $storageDirectory = __DIR__ . DIRECTORY_SEPARATOR . 'private-reports';
        if (!is_dir($storageDirectory) && !mkdir($storageDirectory, 0700, true) && !is_dir($storageDirectory)) {
            respond(500, ['error' => 'The report archive could not be created.']);
        }
        $sha256 = hash_file('sha256', $file['tmp_name']);
        $duplicate = $pdo->prepare('SELECT id FROM admin_reports WHERE sha256 = ?');
        $duplicate->execute([$sha256]);
        if ($duplicate->fetchColumn()) {
            respond(409, ['error' => 'This exact report file has already been uploaded.']);
        }
        $storedName = bin2hex(random_bytes(16));
        $storedPath = $storageDirectory . DIRECTORY_SEPARATOR . $storedName;
        if (!move_uploaded_file($file['tmp_name'], $storedPath)) {
            respond(500, ['error' => 'The report file could not be saved.']);
        }
        try {
            $insert = $pdo->prepare(
                'INSERT INTO admin_reports (original_name, stored_name, extension, file_size, sha256, uploaded_by)
                 VALUES (?, ?, ?, ?, ?, ?)'
            );
            $insert->execute([
                $originalName,
                $storedName,
                $extension,
                (int) $file['size'],
                $sha256,
                (int) $_SESSION['admin_id'],
            ]);
        } catch (PDOException $error) {
            unlink($storedPath);
            if ($error->getCode() === '23000') {
                respond(409, ['error' => 'This exact report file has already been uploaded.']);
            }
            throw $error;
        }
        $preview = [
            'importable' => false,
            'bookings' => 0,
            'inventory' => 0,
            'errors' => [],
            'message' => 'This file is stored in the report archive. Only the provided CSV template can import rows.',
        ];
        if ($extension === 'csv') {
            $parsed = parseReportCsv($pdo, $storedPath);
            $preview['errors'] = $parsed['errors'];
            $preview['bookings'] = count(array_filter($parsed['rows'], static fn ($row): bool => $row['type'] === 'booking'));
            $preview['inventory'] = count(array_filter($parsed['rows'], static fn ($row): bool => $row['type'] === 'inventory'));
            $preview['importable'] = $parsed['errors'] === [] && $parsed['rows'] !== [];
            $preview['message'] = $preview['importable']
                ? 'Preview: ' . $preview['bookings'] . ' booking row(s) and ' . $preview['inventory'] . ' inventory row(s) are ready. Confirm to import.'
                : 'The CSV is archived, but it is not ready to import.';
        }
        respond(201, [
            'message' => 'Report uploaded.',
            'report' => [
                'id' => (int) $pdo->lastInsertId(),
                'original_name' => $originalName,
                'extension' => $extension,
            ],
            'preview' => $preview,
        ]);
    }

    if ($route === 'admin/reports/import' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        $data = requestData();
        $id = filter_var($data['id'] ?? null, FILTER_VALIDATE_INT);
        if (!$id) {
            respond(422, ['error' => 'Choose a valid uploaded CSV report.']);
        }
        $query = $pdo->prepare('SELECT stored_name, extension, imported_at FROM admin_reports WHERE id = ?');
        $query->execute([$id]);
        $report = $query->fetch();
        if (!$report) {
            respond(404, ['error' => 'Uploaded report not found.']);
        }
        if ($report['extension'] !== 'csv') {
            respond(422, ['error' => 'Only CSV files made from the provided Excel template can be imported.']);
        }
        if ($report['imported_at'] !== null) {
            respond(409, ['error' => 'This report has already been imported.']);
        }
        $path = __DIR__ . DIRECTORY_SEPARATOR . 'private-reports' . DIRECTORY_SEPARATOR . $report['stored_name'];
        if (!is_file($path) || !is_readable($path)) {
            respond(404, ['error' => 'The stored report file is unavailable.']);
        }
        $parsed = parseReportCsv($pdo, $path);
        if ($parsed['errors'] !== []) {
            respond(422, ['error' => 'The CSV contains invalid rows.', 'details' => $parsed['errors']]);
        }
        if ($parsed['rows'] === []) {
            respond(422, ['error' => 'The CSV has no data rows to import.']);
        }
        $bookingInsert = $pdo->prepare(
            'INSERT INTO bookings
             (client_name, service_id, stylist_id, appointment_at, quoted_amount, paid_amount, paid_at, status, payment_status)
             VALUES (?, ?, ?, ?, ?, ?, IF(? = \'paid\', NOW(), NULL), ?, ?)'
        );
        $inventoryUpdate = $pdo->prepare('UPDATE products SET stock_quantity = ? WHERE id = ? AND is_active = 1');
        $counts = ['bookings' => 0, 'inventory' => 0];
        $pdo->beginTransaction();
        try {
            foreach ($parsed['rows'] as $row) {
                if ($row['type'] === 'inventory') {
                    $inventoryUpdate->execute([$row['quantity'], $row['product_id']]);
                    if ($inventoryUpdate->rowCount() === 0) {
                        $exists = $pdo->prepare('SELECT id FROM products WHERE id = ? AND is_active = 1');
                        $exists->execute([$row['product_id']]);
                        if (!$exists->fetch()) {
                            throw new RuntimeException('An inventory product changed during import. No rows were imported.');
                        }
                    }
                    $counts['inventory']++;
                    continue;
                }
                $bookingInsert->execute([
                    $row['client_name'],
                    $row['service_id'],
                    $row['stylist_id'],
                    $row['appointment_at'],
                    $row['quoted_amount'],
                    $row['paid_amount'],
                    $row['payment_status'],
                    $row['status'],
                    $row['payment_status'],
                ]);
                $counts['bookings']++;
            }
            $markImported = $pdo->prepare('UPDATE admin_reports SET imported_at = NOW() WHERE id = ? AND imported_at IS NULL');
            $markImported->execute([$id]);
            if ($markImported->rowCount() !== 1) {
                throw new RuntimeException('This report was already imported. No rows were imported.');
            }
            $pdo->commit();
        } catch (Throwable $error) {
            if ($pdo->inTransaction()) {
                $pdo->rollBack();
            }
            throw $error;
        }
        respond(200, ['message' => 'Report imported.', 'bookings' => $counts['bookings'], 'inventory' => $counts['inventory']]);
    }

    if ($route === 'rfid/status' && $method === 'POST') {
        if ($config['rfid_api_key'] === '') {
            respond(503, ['error' => 'RFID API key is not configured on the server.']);
        }
        $apiKey = $_SERVER['HTTP_X_RFID_KEY'] ?? '';
        if (!is_string($apiKey) || !hash_equals($config['rfid_api_key'], $apiKey)) {
            respond(401, ['error' => 'RFID device is not authorized.']);
        }
        $data = requestData();
        $storageDirectory = __DIR__ . DIRECTORY_SEPARATOR . 'private-reports';
        if (!is_dir($storageDirectory)) {
            @mkdir($storageDirectory, 0700, true);
        }
        $statusPayload = [
            'device_ip' => substr(preg_replace('/[^0-9a-fA-F.:]/', '', (string) ($data['device_ip'] ?? ($_SERVER['REMOTE_ADDR'] ?? ''))), 0, 45),
            'reader_ready' => !empty($data['reader_ready']),
            'version_reg' => substr(preg_replace('/[^0-9a-fA-FxX]/', '', (string) ($data['version_reg'] ?? '')), 0, 8),
            'tx_control' => substr(preg_replace('/[^0-9a-fA-FxX]/', '', (string) ($data['tx_control'] ?? '')), 0, 8),
            'antenna_on' => !empty($data['antenna_on']),
            'rssi' => isset($data['rssi']) && is_numeric($data['rssi']) ? (int) $data['rssi'] : null,
            'reported_at' => date('Y-m-d H:i:s'),
            'reported_unix' => time(),
        ];
        file_put_contents(
            $storageDirectory . DIRECTORY_SEPARATOR . 'rfid-device-status.json',
            json_encode($statusPayload, JSON_UNESCAPED_SLASHES)
        );
        respond(200, ['ok' => true]);
    }

    if ($route === 'rfid/latest' && $method === 'GET') {
        $latest = $pdo->query(
            'SELECT r.id, r.card_uid, r.result, r.scanned_at,
                    c.id AS client_id, c.name AS client_name, c.loyalty_points
             FROM rfid_scans r
             LEFT JOIN clients c ON c.id = r.client_id
             ORDER BY r.scanned_at DESC, r.id DESC
             LIMIT 1'
        )->fetch();
        if ($latest) {
            $latest['id'] = (int) $latest['id'];
            $latest['client_id'] = $latest['client_id'] === null ? null : (int) $latest['client_id'];
            $latest['loyalty_points'] = $latest['loyalty_points'] === null ? 0 : (int) $latest['loyalty_points'];
            $latest['reward_threshold'] = 250;
            $latest['reward_unlocked'] = $latest['result'] === 'recognized' && $latest['loyalty_points'] >= 250;
        }
        $device = null;
        $statusFile = __DIR__ . DIRECTORY_SEPARATOR . 'private-reports' . DIRECTORY_SEPARATOR . 'rfid-device-status.json';
        if (is_file($statusFile)) {
            $decoded = json_decode((string) file_get_contents($statusFile), true);
            if (is_array($decoded) && isset($decoded['reported_unix'])) {
                $secondsAgo = max(0, time() - (int) $decoded['reported_unix']);
                $device = [
                    'online' => $secondsAgo <= 25,
                    'seconds_ago' => $secondsAgo,
                    'device_ip' => (string) ($decoded['device_ip'] ?? ''),
                    'reader_ready' => !empty($decoded['reader_ready']),
                    'version_reg' => (string) ($decoded['version_reg'] ?? ''),
                    'tx_control' => (string) ($decoded['tx_control'] ?? ''),
                    'antenna_on' => !empty($decoded['antenna_on']),
                    'rssi' => $decoded['rssi'] ?? null,
                    'reported_at' => (string) ($decoded['reported_at'] ?? ''),
                ];
            }
        }
        $configured = $config['rfid_api_key'] !== '';
        $problem = null;
        if (!$configured) {
            $problem = 'Server RFID API key (SALON_RFID_API_KEY) is not configured.';
        } elseif (!$device || !$device['online']) {
            $problem = 'ESP32 is offline or not reaching this PC. Check USB power, Wi-Fi (realme C53), and ensure Arduino IDE uses Flash Size: 4MB (not 8MB).';
        } elseif (!$device['reader_ready']) {
            $problem = 'ESP32 is online, but the RC522 module is NOT detected (' . ($device['version_reg'] ?: '0x00') . '). Check 3.3V power, GND, and SPI wires (SDA=D5, SCK=D18, MOSI=D23, MISO=D19, RST=D22).';
        } elseif (!$device['antenna_on']) {
            $problem = 'RC522 chip responded (' . $device['version_reg'] . '), but its 13.56 MHz RF antenna is OFF (TxControl=' . $device['tx_control'] . '). Check 3.3V power stability.';
        }
        respond(200, [
            'configured' => $configured,
            'db_ok' => true,
            'device' => $device,
            'problem' => $problem,
            'latest_scan' => $latest ?: null,
        ]);
    }

    if ($route === 'admin/rfid' && $method === 'GET') {
        requireAdmin();
        $clients = $pdo->query(
            'SELECT id, name, rfid_uid, loyalty_points, is_active, created_at
             FROM clients
             ORDER BY created_at DESC, id DESC'
        )->fetchAll();
        foreach ($clients as &$clientRow) {
            $clientRow['id'] = (int) $clientRow['id'];
            $clientRow['loyalty_points'] = (int) $clientRow['loyalty_points'];
            $clientRow['is_active'] = (bool) $clientRow['is_active'];
        }
        unset($clientRow);
        $scans = $pdo->query(
            'SELECT r.id, r.client_id, c.name AS client_name, c.loyalty_points, r.card_uid, r.result, r.scanned_at
             FROM rfid_scans r
             LEFT JOIN clients c ON c.id = r.client_id
             ORDER BY r.scanned_at DESC, r.id DESC
             LIMIT 50'
        )->fetchAll();
        foreach ($scans as &$scanRow) {
            $scanRow['id'] = (int) $scanRow['id'];
            $scanRow['client_id'] = $scanRow['client_id'] === null ? null : (int) $scanRow['client_id'];
            $scanRow['loyalty_points'] = $scanRow['loyalty_points'] === null ? 0 : (int) $scanRow['loyalty_points'];
        }
        unset($scanRow);
        respond(200, [
            'configured' => $config['rfid_api_key'] !== '',
            'clients' => $clients,
            'scans' => $scans,
        ]);
    }

    if ($route === 'admin/rfid/clients' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        $data = requestData();
        $name = trim((string) ($data['name'] ?? ''));
        $uid = strtoupper(preg_replace('/[^A-F0-9]/i', '', (string) ($data['rfid_uid'] ?? '')));
        $pointsRaw = $data['loyalty_points'] ?? 0;
        $points = $pointsRaw === '' ? 0 : filter_var($pointsRaw, FILTER_VALIDATE_INT);
        if ($name === '' || !preg_match('~^.{1,120}$~us', $name)) {
            respond(422, ['error' => 'Enter a valid client name (1 to 120 characters).']);
        }
        if ($uid === '' || strlen($uid) > 32) {
            respond(422, ['error' => 'Enter a valid hexadecimal RFID card UID (e.g. 04A1B2C3).']);
        }
        if ($points === false || $points < 0 || $points > 1000000) {
            respond(422, ['error' => 'Loyalty points must be between 0 and 1,000,000.']);
        }
        try {
            $insert = $pdo->prepare('INSERT INTO clients (name, rfid_uid, loyalty_points, is_active) VALUES (?, ?, ?, 1)');
            $insert->execute([$name, $uid, $points]);
        } catch (PDOException $error) {
            if ($error->getCode() === '23000') {
                respond(409, ['error' => 'That RFID card UID is already registered to a client.']);
            }
            throw $error;
        }
        respond(201, [
            'message' => 'RFID card registered.',
            'client' => [
                'id' => (int) $pdo->lastInsertId(),
                'name' => $name,
                'rfid_uid' => $uid,
                'loyalty_points' => $points,
                'is_active' => true,
            ],
        ]);
    }

    if ($route === 'admin/rfid/clients/name' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        $data = requestData();
        $id = filter_var($data['id'] ?? null, FILTER_VALIDATE_INT);
        $name = trim((string) ($data['name'] ?? ''));
        if (!$id || $name === '' || !preg_match('~^.{1,120}$~us', $name)) {
            respond(422, ['error' => 'Enter a valid client name (1 to 120 characters).']);
        }
        $update = $pdo->prepare('UPDATE clients SET name = ? WHERE id = ?');
        $update->execute([$name, $id]);
        if ($update->rowCount() === 0) {
            $exists = $pdo->prepare('SELECT id FROM clients WHERE id = ?');
            $exists->execute([$id]);
            if (!$exists->fetch()) {
                respond(404, ['error' => 'RFID client not found.']);
            }
        }
        respond(200, ['message' => 'Client name updated.', 'name' => $name]);
    }

    if ($route === 'admin/rfid/clients/points' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        $data = requestData();
        $id = filter_var($data['id'] ?? null, FILTER_VALIDATE_INT);
        $points = filter_var($data['loyalty_points'] ?? null, FILTER_VALIDATE_INT);
        if (!$id || $points === false || $points < 0 || $points > 1000000) {
            respond(422, ['error' => 'Enter a valid non-negative loyalty points balance.']);
        }
        $update = $pdo->prepare('UPDATE clients SET loyalty_points = ? WHERE id = ?');
        $update->execute([$points, $id]);
        if ($update->rowCount() === 0) {
            $exists = $pdo->prepare('SELECT id FROM clients WHERE id = ?');
            $exists->execute([$id]);
            if (!$exists->fetch()) {
                respond(404, ['error' => 'RFID client not found.']);
            }
        }
        respond(200, ['message' => 'Loyalty points updated.', 'loyalty_points' => $points]);
    }

    if ($route === 'admin/rfid/clients/status' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        $data = requestData();
        $id = filter_var($data['id'] ?? null, FILTER_VALIDATE_INT);
        if (!$id || !isset($data['is_active'])) {
            respond(422, ['error' => 'Invalid RFID client update.']);
        }
        $isActive = !empty($data['is_active']) ? 1 : 0;
        $update = $pdo->prepare('UPDATE clients SET is_active = ? WHERE id = ?');
        $update->execute([$isActive, $id]);
        if ($update->rowCount() === 0) {
            $exists = $pdo->prepare('SELECT id FROM clients WHERE id = ?');
            $exists->execute([$id]);
            if (!$exists->fetch()) {
                respond(404, ['error' => 'RFID client not found.']);
            }
        }
        respond(200, ['message' => $isActive ? 'RFID card activated.' : 'RFID card deactivated.']);
    }

    if ($route === 'admin/rfid/clients/delete' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        $data = requestData();
        $id = filter_var($data['id'] ?? null, FILTER_VALIDATE_INT);
        if (!$id) {
            respond(422, ['error' => 'Choose a valid RFID client to delete.']);
        }
        $delete = $pdo->prepare('DELETE FROM clients WHERE id = ?');
        $delete->execute([$id]);
        if ($delete->rowCount() === 0) {
            respond(404, ['error' => 'RFID client not found.']);
        }
        respond(200, ['message' => 'RFID client removed.']);
    }

    if ($route === 'gallery' && $method === 'GET') {
        ensureGalleryTable($pdo);
        $items = $pdo->query(
            'SELECT id, title, client_label, caption, image_url, created_at
             FROM gallery_items ORDER BY created_at DESC, id DESC'
        )->fetchAll();
        foreach ($items as &$item) {
            $item['id'] = (int) $item['id'];
        }
        unset($item);
        respond(200, ['items' => $items]);
    }

    if ($route === 'admin/gallery' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        ensureGalleryTable($pdo);

        $contentType = $_SERVER['CONTENT_TYPE'] ?? '';
        $isMultipart = is_string($contentType) && str_contains(strtolower($contentType), 'multipart/form-data');
        $input = $isMultipart ? $_POST : requestData();

        $title = trim((string) ($input['title'] ?? ''));
        $clientLabel = trim((string) ($input['client_label'] ?? ''));
        $caption = trim((string) ($input['caption'] ?? ''));
        if (mb_strlen($title, 'UTF-8') < 1 || mb_strlen($title, 'UTF-8') > 160) {
            respond(422, ['error' => 'Enter a photo title (1 to 160 characters).']);
        }
        if (mb_strlen($clientLabel, 'UTF-8') > 120) {
            respond(422, ['error' => 'Client / service label must be 120 characters or fewer.']);
        }
        if (mb_strlen($caption, 'UTF-8') > 500) {
            respond(422, ['error' => 'Caption must be 500 characters or fewer.']);
        }

        $storedFile = null;
        $imageUrl = '';
        $uploadedFile = $_FILES['image_file'] ?? null;
        if (is_array($uploadedFile) && ($uploadedFile['error'] ?? UPLOAD_ERR_NO_FILE) !== UPLOAD_ERR_NO_FILE) {
            if (($uploadedFile['error'] ?? UPLOAD_ERR_NO_FILE) !== UPLOAD_ERR_OK) {
                respond(422, ['error' => 'Image upload failed. Please try another image.']);
            }
            $tmpPath = (string) ($uploadedFile['tmp_name'] ?? '');
            $fileSize = (int) ($uploadedFile['size'] ?? 0);
            if ($tmpPath === '' || !is_uploaded_file($tmpPath) || $fileSize <= 0 || $fileSize > 5 * 1024 * 1024) {
                respond(422, ['error' => 'Image file must be under 5 MB.']);
            }
            $header = file_get_contents($tmpPath, false, null, 0, 16);
            $ext = null;
            if (is_string($header)) {
                if (str_starts_with($header, "\xFF\xD8\xFF")) {
                    $ext = 'jpg';
                } elseif (str_starts_with($header, "\x89PNG\r\n\x1A\n")) {
                    $ext = 'png';
                } elseif (str_starts_with($header, 'GIF87a') || str_starts_with($header, 'GIF89a')) {
                    $ext = 'gif';
                } elseif (strlen($header) >= 12 && substr($header, 0, 4) === 'RIFF' && substr($header, 8, 4) === 'WEBP') {
                    $ext = 'webp';
                }
            }
            if ($ext === null) {
                respond(415, ['error' => 'Upload a valid JPG, PNG, WebP, or GIF image.']);
            }
            $galleryDir = dirname(__DIR__) . DIRECTORY_SEPARATOR . 'uploads' . DIRECTORY_SEPARATOR . 'gallery';
            if (!is_dir($galleryDir) && !mkdir($galleryDir, 0755, true) && !is_dir($galleryDir)) {
                respond(500, ['error' => 'Gallery upload folder could not be created.']);
            }
            $storedFile = bin2hex(random_bytes(16)) . '.' . $ext;
            $targetPath = $galleryDir . DIRECTORY_SEPARATOR . $storedFile;
            if (!move_uploaded_file($tmpPath, $targetPath)) {
                respond(500, ['error' => 'Could not save the uploaded image file.']);
            }
            $imageUrl = 'uploads/gallery/' . $storedFile;
        } else {
            $imageUrl = trim((string) ($input['image_url'] ?? ''));
            if (!preg_match('/^https?:\/\/.{4,490}$/i', $imageUrl)) {
                respond(422, ['error' => 'Upload an image file or enter a valid http(s) image URL.']);
            }
        }

        $insert = $pdo->prepare(
            'INSERT INTO gallery_items (title, client_label, caption, image_url, stored_file) VALUES (?, ?, ?, ?, ?)'
        );
        $insert->execute([$title, $clientLabel, $caption, $imageUrl, $storedFile]);
        $itemId = (int) $pdo->lastInsertId();
        respond(201, [
            'message' => 'Gallery photo added.',
            'item' => [
                'id' => $itemId,
                'title' => $title,
                'client_label' => $clientLabel,
                'caption' => $caption,
                'image_url' => $imageUrl,
                'created_at' => date('Y-m-d H:i:s'),
            ],
        ]);
    }

    if ($route === 'admin/gallery/delete' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        ensureGalleryTable($pdo);
        $data = requestData();
        $id = filter_var($data['id'] ?? null, FILTER_VALIDATE_INT);
        if (!$id) {
            respond(422, ['error' => 'Choose a valid gallery photo to delete.']);
        }
        $select = $pdo->prepare('SELECT stored_file FROM gallery_items WHERE id = ?');
        $select->execute([$id]);
        $row = $select->fetch();
        if (!$row) {
            respond(404, ['error' => 'Gallery photo not found.']);
        }
        $delete = $pdo->prepare('DELETE FROM gallery_items WHERE id = ?');
        $delete->execute([$id]);
        $storedFile = trim((string) ($row['stored_file'] ?? ''));
        if ($storedFile !== '') {
            $filePath = dirname(__DIR__) . DIRECTORY_SEPARATOR . 'uploads' . DIRECTORY_SEPARATOR . 'gallery' . DIRECTORY_SEPARATOR . basename($storedFile);
            if (is_file($filePath)) {
                @unlink($filePath);
            }
        }
        respond(200, ['message' => 'Gallery photo removed.']);
    }

    if ($route === 'client/session' && $method === 'GET') {
        ensureClientAccountsTable($pdo);
        $accountId = (int) ($_SESSION['client_account_id'] ?? 0);
        if ($accountId <= 0) {
            respond(200, ['authenticated' => false, 'account' => null]);
        }
        $stmt = $pdo->prepare('SELECT id, full_name, email, created_at FROM client_accounts WHERE id = ? AND is_active = 1');
        $stmt->execute([$accountId]);
        $account = $stmt->fetch();
        if (!$account) {
            unset($_SESSION['client_account_id']);
            respond(200, ['authenticated' => false, 'account' => null]);
        }
        $account['id'] = (int) $account['id'];
        respond(200, ['authenticated' => true, 'account' => $account]);
    }

    if ($route === 'client/register' && $method === 'POST') {
        ensureClientAccountsTable($pdo);
        $data = requestData();
        $fullName = trim((string) ($data['full_name'] ?? ''));
        $email = strtolower(trim((string) ($data['email'] ?? '')));
        $password = (string) ($data['password'] ?? '');
        if (mb_strlen($fullName, 'UTF-8') < 2 || mb_strlen($fullName, 'UTF-8') > 120) {
            respond(422, ['error' => 'Enter your full name (2 to 120 characters).']);
        }
        if ($email === '' || strlen($email) > 190 || !filter_var($email, FILTER_VALIDATE_EMAIL)) {
            respond(422, ['error' => 'Enter a valid email address.']);
        }
        if (strlen($password) < 8 || strlen($password) > 128) {
            respond(422, ['error' => 'Password must be at least 8 characters.']);
        }

        $exists = $pdo->prepare('SELECT id FROM client_accounts WHERE email = ?');
        $exists->execute([$email]);
        if ($exists->fetch()) {
            respond(409, ['error' => 'An account with that email already exists.']);
        }
        $hash = password_hash($password, PASSWORD_DEFAULT);
        try {
            $insert = $pdo->prepare(
                'INSERT INTO client_accounts (full_name, email, password_hash, is_active) VALUES (?, ?, ?, 1)'
            );
            $insert->execute([$fullName, $email, $hash]);
            $accountId = (int) $pdo->lastInsertId();
        } catch (PDOException $error) {
            if ($error->getCode() === '23000') {
                respond(409, ['error' => 'An account with that email already exists.']);
            }
            throw $error;
        }
        $_SESSION['client_account_id'] = $accountId;
        respond(201, [
            'authenticated' => true,
            'message' => 'Account created and signed in.',
            'account' => [
                'id' => $accountId,
                'full_name' => $fullName,
                'email' => $email,
                'created_at' => date('Y-m-d H:i:s'),
            ],
        ]);
    }

    if ($route === 'client/login' && $method === 'POST') {
        ensureClientAccountsTable($pdo);
        $data = requestData();
        $email = strtolower(trim((string) ($data['email'] ?? '')));
        $password = (string) ($data['password'] ?? '');
        if ($email === '' || $password === '') {
            respond(422, ['error' => 'Enter your email and password.']);
        }
        $stmt = $pdo->prepare(
            'SELECT id, full_name, email, password_hash, created_at FROM client_accounts WHERE email = ? AND is_active = 1'
        );
        $stmt->execute([$email]);
        $row = $stmt->fetch();
        if (!$row || !password_verify($password, $row['password_hash'])) {
            respond(401, ['error' => 'Invalid email or password.']);
        }
        $_SESSION['client_account_id'] = (int) $row['id'];
        respond(200, [
            'authenticated' => true,
            'message' => 'Signed in.',
            'account' => [
                'id' => (int) $row['id'],
                'full_name' => $row['full_name'],
                'email' => $row['email'],
                'created_at' => $row['created_at'],
            ],
        ]);
    }

    if ($route === 'client/logout' && $method === 'POST') {
        unset($_SESSION['client_account_id']);
        respond(200, ['authenticated' => false, 'account' => null]);
    }

    if ($route === 'client/bookings' && $method === 'GET') {
        ensureClientAccountsTable($pdo);
        ensureBookingExtrasSchema($pdo);
        $accountId = (int) ($_SESSION['client_account_id'] ?? 0);
        if ($accountId <= 0) {
            respond(401, ['error' => 'Please sign in to view your bookings.']);
        }
        $acctStmt = $pdo->prepare('SELECT id, LOWER(email) AS email FROM client_accounts WHERE id = ? AND is_active = 1');
        $acctStmt->execute([$accountId]);
        $acct = $acctStmt->fetch();
        if (!$acct) {
            respond(401, ['error' => 'Please sign in to view your bookings.']);
        }
        $stmt = $pdo->prepare(
            'SELECT b.id, b.client_name, b.client_email, s.name AS service_name, st.name AS stylist_name,
                    b.appointment_at, b.quoted_amount, b.paid_amount, b.status, b.payment_status,
                    b.payment_method, b.status_note, b.cancelled_by, b.approved_at, b.cancelled_at, b.created_at
             FROM bookings b
             JOIN services s ON s.id = b.service_id
             JOIN stylists st ON st.id = b.stylist_id
             WHERE b.client_account_id = ? OR LOWER(b.client_email) = ?
             ORDER BY b.created_at DESC, b.id DESC
             LIMIT 50'
        );
        $stmt->execute([$accountId, $acct['email']]);
        $rows = $stmt->fetchAll();
        $notifStmt = $pdo->prepare('SELECT id, event_type, subject, delivery_status, sent_at, created_at FROM booking_notifications WHERE booking_id = ? ORDER BY created_at DESC, id DESC LIMIT 5');
        foreach ($rows as &$row) {
            $row['id'] = (int) $row['id'];
            $row['quoted_amount'] = (float) $row['quoted_amount'];
            $row['paid_amount'] = $row['paid_amount'] === null ? null : (float) $row['paid_amount'];
            $notifStmt->execute([$row['id']]);
            $row['notifications'] = $notifStmt->fetchAll();
        }
        unset($row);
        respond(200, ['bookings' => $rows]);
    }

    if ($route === 'client/bookings/cancel' && $method === 'POST') {
        ensureClientAccountsTable($pdo);
        ensureBookingExtrasSchema($pdo);
        $accountId = (int) ($_SESSION['client_account_id'] ?? 0);
        if ($accountId <= 0) {
            respond(401, ['error' => 'Please sign in to manage your bookings.']);
        }
        $acctStmt = $pdo->prepare('SELECT id, LOWER(email) AS email FROM client_accounts WHERE id = ? AND is_active = 1');
        $acctStmt->execute([$accountId]);
        $acct = $acctStmt->fetch();
        if (!$acct) {
            respond(401, ['error' => 'Please sign in to manage your bookings.']);
        }
        $data = requestData();
        $id = filter_var($data['id'] ?? null, FILTER_VALIDATE_INT);
        $reason = mb_substr(trim((string) ($data['reason'] ?? '')), 0, 300, 'UTF-8');
        if (!$id) {
            respond(422, ['error' => 'Choose a valid booking to cancel.']);
        }
        $checkStmt = $pdo->prepare('SELECT id, status, status_note FROM bookings WHERE id = ? AND (client_account_id = ? OR LOWER(client_email) = ?)');
        $checkStmt->execute([$id, $accountId, $acct['email']]);
        $booking = $checkStmt->fetch();
        if (!$booking) {
            respond(404, ['error' => 'Booking not found.']);
        }
        if ($booking['status'] === 'completed') {
            respond(422, ['error' => 'Completed bookings cannot be cancelled.']);
        }
        if ($booking['status'] === 'cancelled') {
            respond(422, ['error' => 'This booking is already cancelled.']);
        }
        $nextNote = $reason !== '' ? $reason : (string) $booking['status_note'];
        $upd = $pdo->prepare("UPDATE bookings SET status = 'cancelled', cancelled_by = 'client', cancelled_at = NOW(), status_note = ? WHERE id = ?");
        $upd->execute([$nextNote, $id]);
        insertBookingNotification($pdo, (int) $id, 'cancelled_by_client', $reason);
        respond(200, ['message' => 'Booking cancelled.', 'booking_id' => $id]);
    }

    if ($route === 'client/notifications' && $method === 'GET') {
        ensureClientAccountsTable($pdo);
        ensureBookingExtrasSchema($pdo);
        $accountId = (int) ($_SESSION['client_account_id'] ?? 0);
        if ($accountId <= 0) {
            respond(401, ['error' => 'Please sign in to view your notifications.']);
        }
        $acctStmt = $pdo->prepare('SELECT id, LOWER(email) AS email FROM client_accounts WHERE id = ? AND is_active = 1');
        $acctStmt->execute([$accountId]);
        $acct = $acctStmt->fetch();
        if (!$acct) {
            respond(401, ['error' => 'Please sign in to view your notifications.']);
        }
        $stmt = $pdo->prepare(
            'SELECT bn.id, bn.booking_id, bn.event_type, bn.subject, bn.message_body, bn.delivery_status,
                    bn.is_read, s.name AS service_name, st.name AS stylist_name, b.appointment_at,
                    b.status AS booking_status, b.payment_status, bn.sent_at, bn.created_at
             FROM booking_notifications bn
             JOIN bookings b ON b.id = bn.booking_id
             JOIN services s ON s.id = b.service_id
             JOIN stylists st ON st.id = b.stylist_id
             WHERE b.client_account_id = ? OR LOWER(bn.recipient_email) = ? OR LOWER(b.client_email) = ?
             ORDER BY bn.created_at DESC, bn.id DESC
             LIMIT 25'
        );
        $stmt->execute([$accountId, $acct['email'], $acct['email']]);
        $rows = $stmt->fetchAll();
        $unread = 0;
        foreach ($rows as &$row) {
            $row['id'] = (int) $row['id'];
            $row['booking_id'] = (int) $row['booking_id'];
            $row['is_read'] = (bool) $row['is_read'];
            if (!$row['is_read']) {
                $unread++;
            }
        }
        unset($row);
        respond(200, ['notifications' => $rows, 'unread_count' => $unread]);
    }

    if ($route === 'client/notifications/read' && $method === 'POST') {
        ensureClientAccountsTable($pdo);
        ensureBookingExtrasSchema($pdo);
        $accountId = (int) ($_SESSION['client_account_id'] ?? 0);
        if ($accountId <= 0) {
            respond(401, ['error' => 'Please sign in to update notifications.']);
        }
        $acctStmt = $pdo->prepare('SELECT id, LOWER(email) AS email FROM client_accounts WHERE id = ? AND is_active = 1');
        $acctStmt->execute([$accountId]);
        $acct = $acctStmt->fetch();
        if (!$acct) {
            respond(401, ['error' => 'Please sign in to update notifications.']);
        }
        $upd = $pdo->prepare(
            'UPDATE booking_notifications bn
             JOIN bookings b ON b.id = bn.booking_id
             SET bn.is_read = 1
             WHERE bn.is_read = 0 AND (b.client_account_id = ? OR LOWER(bn.recipient_email) = ? OR LOWER(b.client_email) = ?)'
        );
        $upd->execute([$accountId, $acct['email'], $acct['email']]);
        respond(200, ['message' => 'Notifications marked as read.']);
    }

    if ($route === 'client/notifications/lookup' && $method === 'POST') {
        ensureClientAccountsTable($pdo);
        ensureBookingExtrasSchema($pdo);
        $data = requestData();
        $email = strtolower(trim((string) ($data['email'] ?? '')));
        if ($email === '' || strlen($email) > 190 || !filter_var($email, FILTER_VALIDATE_EMAIL)) {
            respond(422, ['error' => 'Enter a valid email address to check your notifications.']);
        }
        if (!empty($data['mark_read'])) {
            $upd = $pdo->prepare(
                'UPDATE booking_notifications bn
                 JOIN bookings b ON b.id = bn.booking_id
                 LEFT JOIN client_accounts ca ON ca.id = b.client_account_id AND ca.is_active = 1
                 SET bn.is_read = 1
                 WHERE bn.is_read = 0
                   AND (LOWER(bn.recipient_email) = ? OR LOWER(b.client_email) = ? OR LOWER(COALESCE(ca.email, \'\')) = ?)'
            );
            $upd->execute([$email, $email, $email]);
        }
        $stmt = $pdo->prepare(
            'SELECT bn.id, bn.booking_id, bn.event_type, bn.subject, bn.message_body, bn.delivery_status, bn.is_read,
                    s.name AS service_name, st.name AS stylist_name, b.appointment_at,
                    b.status AS booking_status, b.payment_status, bn.sent_at, bn.created_at
             FROM booking_notifications bn
             JOIN bookings b ON b.id = bn.booking_id
             JOIN services s ON s.id = b.service_id
             JOIN stylists st ON st.id = b.stylist_id
             LEFT JOIN client_accounts ca ON ca.id = b.client_account_id AND ca.is_active = 1
             WHERE LOWER(bn.recipient_email) = ? OR LOWER(b.client_email) = ? OR LOWER(COALESCE(ca.email, \'\')) = ?
             ORDER BY bn.created_at DESC, bn.id DESC
             LIMIT 25'
        );
        $stmt->execute([$email, $email, $email]);
        $rows = $stmt->fetchAll();
        $unread = 0;
        foreach ($rows as &$row) {
            $row['id'] = (int) $row['id'];
            $row['booking_id'] = (int) $row['booking_id'];
            $row['is_read'] = (bool) $row['is_read'];
            if (!$row['is_read']) {
                $unread++;
            }
        }
        unset($row);
        respond(200, ['email' => $email, 'notifications' => $rows, 'unread_count' => $unread]);
    }

    if ($route === 'admin/client-accounts' && $method === 'GET') {
        requireAdmin();
        ensureClientAccountsTable($pdo);
        ensureBookingExtrasSchema($pdo);
        $accounts = $pdo->query(
            'SELECT id, full_name, email, is_active, created_at, updated_at
             FROM client_accounts ORDER BY created_at DESC, id DESC'
        )->fetchAll();
        $bookingStmt = $pdo->prepare(
            'SELECT b.id, s.name AS service_name, st.name AS stylist_name, b.appointment_at,
                    b.quoted_amount, b.paid_amount, b.status, b.payment_status, b.payment_method,
                    b.status_note, b.cancelled_by
             FROM bookings b
             JOIN services s ON s.id = b.service_id
             JOIN stylists st ON st.id = b.stylist_id
             WHERE b.client_account_id = ? OR LOWER(b.client_email) = ?
             ORDER BY b.created_at DESC, b.id DESC
             LIMIT 10'
        );
        foreach ($accounts as &$account) {
            $account['id'] = (int) $account['id'];
            $account['is_active'] = (bool) $account['is_active'];
            $bookingStmt->execute([$account['id'], strtolower((string) $account['email'])]);
            $accountBookings = $bookingStmt->fetchAll();
            foreach ($accountBookings as &$ab) {
                $ab['id'] = (int) $ab['id'];
                $ab['quoted_amount'] = (float) $ab['quoted_amount'];
                $ab['paid_amount'] = $ab['paid_amount'] === null ? null : (float) $ab['paid_amount'];
            }
            unset($ab);
            $account['bookings'] = $accountBookings;
        }
        unset($account);
        respond(200, ['accounts' => $accounts]);
    }

    if ($route === 'admin/client-accounts/password' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        ensureClientAccountsTable($pdo);
        $data = requestData();
        $id = filter_var($data['id'] ?? null, FILTER_VALIDATE_INT);
        $newPassword = (string) ($data['new_password'] ?? '');
        if (!$id) {
            respond(422, ['error' => 'Choose a valid client account.']);
        }
        if (strlen($newPassword) < 8 || strlen($newPassword) > 128) {
            respond(422, ['error' => 'New password must be at least 8 characters.']);
        }
        $hash = password_hash($newPassword, PASSWORD_DEFAULT);
        $update = $pdo->prepare('UPDATE client_accounts SET password_hash = ? WHERE id = ?');
        $update->execute([$hash, $id]);
        if ($update->rowCount() === 0) {
            $exists = $pdo->prepare('SELECT id FROM client_accounts WHERE id = ?');
            $exists->execute([$id]);
            if (!$exists->fetch()) {
                respond(404, ['error' => 'Client account not found.']);
            }
        }
        respond(200, ['message' => 'Client password reset.']);
    }

    if ($route === 'admin/client-accounts/delete' && $method === 'POST') {
        requireAdmin();
        requireCsrf();
        ensureClientAccountsTable($pdo);
        $data = requestData();
        $id = filter_var($data['id'] ?? null, FILTER_VALIDATE_INT);
        if (!$id) {
            respond(422, ['error' => 'Choose a valid client account to delete.']);
        }
        $delete = $pdo->prepare('DELETE FROM client_accounts WHERE id = ?');
        $delete->execute([$id]);
        if ($delete->rowCount() === 0) {
            respond(404, ['error' => 'Client account not found.']);
        }
        respond(200, ['message' => 'Client account deleted.']);
    }

    if ($route === 'rfid/scan' && $method === 'POST') {
        if ($config['rfid_api_key'] === '') {
            respond(503, ['error' => 'RFID API key is not configured on the server.']);
        }
        $apiKey = $_SERVER['HTTP_X_RFID_KEY'] ?? '';
        if (!is_string($apiKey) || !hash_equals($config['rfid_api_key'], $apiKey)) {
            respond(401, ['error' => 'RFID device is not authorized.']);
        }
        $data = requestData();
        $uid = strtoupper(preg_replace('/[^A-F0-9]/i', '', (string) ($data['card_uid'] ?? '')));
        if ($uid === '' || strlen($uid) > 32) {
            respond(422, ['error' => 'A valid RFID card UID is required.']);
        }
        $clientQuery = $pdo->prepare('SELECT id, name, loyalty_points, is_active FROM clients WHERE rfid_uid = ?');
        $clientQuery->execute([$uid]);
        $client = $clientQuery->fetch();
        $pointsPerTap = 50;
        $autoRegistered = false;

        if ($client && !(int) $client['is_active']) {
            $scan = $pdo->prepare('INSERT INTO rfid_scans (client_id, card_uid, result) VALUES (?, ?, ?)');
            $scan->execute([$client['id'], $uid, 'unknown']);
            respond(403, ['error' => 'Card is deactivated.', 'recognized' => false]);
        }

        if (!$client) {
            $defaultName = 'Client ' . $uid;
            $create = $pdo->prepare('INSERT INTO clients (name, rfid_uid, loyalty_points, is_active) VALUES (?, ?, ?, 1)');
            $create->execute([$defaultName, $uid, $pointsPerTap]);
            $clientId = (int) $pdo->lastInsertId();
            $clientName = $defaultName;
            $newPoints = $pointsPerTap;
            $autoRegistered = true;
        } else {
            $clientId = (int) $client['id'];
            $clientName = $client['name'];
            $newPoints = (int) $client['loyalty_points'] + $pointsPerTap;
            $award = $pdo->prepare('UPDATE clients SET loyalty_points = ? WHERE id = ?');
            $award->execute([$newPoints, $clientId]);
        }

        $scan = $pdo->prepare('INSERT INTO rfid_scans (client_id, card_uid, result) VALUES (?, ?, ?)');
        $scan->execute([$clientId, $uid, 'recognized']);

        respond(200, [
            'recognized' => true,
            'auto_registered' => $autoRegistered,
            'client' => [
                'id' => $clientId,
                'name' => $clientName,
                'loyalty_points' => $newPoints,
                'points_added' => $pointsPerTap,
                'reward_threshold' => 250,
                'reward_unlocked' => $newPoints >= 250,
            ],
            'message' => $autoRegistered
                ? 'New card auto-registered. +' . $pointsPerTap . ' loyalty points.'
                : 'Card recognized. +' . $pointsPerTap . ' loyalty points.',
        ]);
    }

    respond(404, ['error' => 'API route not found.']);
} catch (PDOException $error) {
    error_log('Salon API database error: ' . $error->getMessage());
    respond(503, ['error' => 'Salon database is unavailable. Check the Laragon database service and setup instructions.']);
} catch (Throwable $error) {
    error_log('Salon API error: ' . $error->getMessage());
    respond(500, ['error' => 'The request could not be completed. Check the PHP error log.']);
}
