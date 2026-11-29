<?php
declare(strict_types=1);

$config = [
    'db_host' => getenv('SALON_DB_HOST') ?: (getenv('MYSQLHOST') ?: '127.0.0.1'),
    'db_port' => getenv('SALON_DB_PORT') ?: (getenv('MYSQLPORT') ?: '3306'),
    'db_name' => getenv('SALON_DB_NAME') ?: (getenv('MYSQLDATABASE') ?: 'jen_salon'),
    'db_user' => getenv('SALON_DB_USER') ?: (getenv('MYSQLUSER') ?: 'root'),
    'db_password' => getenv('SALON_DB_PASSWORD') ?: (getenv('MYSQLPASSWORD') ?: ''),
    'rfid_api_key' => getenv('SALON_RFID_API_KEY') ?: '',
    // Websites allowed to call this API from a browser (CORS). Add your hosted site URL in config.local.php.
    'allowed_origins' => ['https://killernoyt-png.github.io'],
];

// Server-specific overrides (database credentials, RFID key, extra origins) live in
// api/config.local.php, which is NOT committed to Git. See config.local.example.php.
$localConfigFile = __DIR__ . '/config.local.php';
if (is_file($localConfigFile)) {
    $localConfig = require $localConfigFile;
    if (is_array($localConfig)) {
        $config = array_replace($config, $localConfig);
    }
}

return $config;
