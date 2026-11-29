<?php
declare(strict_types=1);

// Copy this file to config.local.php on the hosting server and fill in the values.
// config.local.php is ignored by Git so passwords never reach GitHub.
return [
    'db_host' => 'localhost',                 // shown in your hosting control panel (often NOT "localhost")
    'db_port' => '3306',
    'db_name' => 'YOUR_DATABASE_NAME',
    'db_user' => 'YOUR_DATABASE_USER',
    'db_password' => 'YOUR_DATABASE_PASSWORD',
    'rfid_api_key' => 'SAME_KEY_AS_FIRMWARE_secrets.h',
    // Sites allowed to call this API from a browser. Keep your GitHub Pages site here.
    'allowed_origins' => [
        'https://killernoyt-png.github.io',
    ],
];
