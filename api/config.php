<?php
declare(strict_types=1);

return [
    'db_host' => getenv('SALON_DB_HOST') ?: '127.0.0.1',
    'db_port' => getenv('SALON_DB_PORT') ?: '3306',
    'db_name' => getenv('SALON_DB_NAME') ?: 'jen_salon',
    'db_user' => getenv('SALON_DB_USER') ?: 'root',
    'db_password' => getenv('SALON_DB_PASSWORD') ?: '',
    'rfid_api_key' => getenv('SALON_RFID_API_KEY') ?: '',
];
