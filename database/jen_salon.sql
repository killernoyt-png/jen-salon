CREATE DATABASE IF NOT EXISTS jen_salon CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE jen_salon;

CREATE TABLE IF NOT EXISTS admins (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  username VARCHAR(80) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_admins_username (username)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS services (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  slug VARCHAR(80) NOT NULL,
  name VARCHAR(160) NOT NULL,
  category VARCHAR(80) NOT NULL,
  description VARCHAR(500) NOT NULL,
  price DECIMAL(10,2) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  PRIMARY KEY (id),
  UNIQUE KEY uq_services_slug (slug)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS stylists (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  slug VARCHAR(80) NOT NULL,
  name VARCHAR(120) NOT NULL,
  role VARCHAR(160) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  PRIMARY KEY (id),
  UNIQUE KEY uq_stylists_slug (slug)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS service_stylists (
  service_id BIGINT UNSIGNED NOT NULL,
  stylist_id BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (service_id, stylist_id),
  CONSTRAINT fk_service_stylists_service FOREIGN KEY (service_id) REFERENCES services (id),
  CONSTRAINT fk_service_stylists_stylist FOREIGN KEY (stylist_id) REFERENCES stylists (id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS bookings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  client_name VARCHAR(120) NOT NULL,
  client_email VARCHAR(190) NOT NULL DEFAULT '',
  client_account_id BIGINT UNSIGNED NULL,
  service_id BIGINT UNSIGNED NOT NULL,
  stylist_id BIGINT UNSIGNED NOT NULL,
  appointment_at DATETIME NOT NULL,
  quoted_amount DECIMAL(10,2) NOT NULL,
  paid_amount DECIMAL(10,2) NULL,
  paid_at DATETIME NULL,
  status ENUM('pending', 'confirmed', 'completed', 'cancelled') NOT NULL DEFAULT 'pending',
  payment_status ENUM('unpaid', 'paid') NOT NULL DEFAULT 'unpaid',
  payment_method ENUM('cash', 'gcash') NOT NULL DEFAULT 'cash',
  reward_requested TINYINT(1) NOT NULL DEFAULT 0,
  status_note VARCHAR(300) NOT NULL DEFAULT '',
  cancelled_by ENUM('admin', 'client') NULL,
  approved_at DATETIME NULL,
  cancelled_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_bookings_created (created_at, id),
  KEY idx_bookings_appointment (appointment_at, status),
  KEY idx_bookings_income (payment_status, appointment_at),
  KEY idx_bookings_client_email (client_email),
  KEY idx_bookings_slot_lookup (stylist_id, appointment_at, status),
  CONSTRAINT fk_bookings_service FOREIGN KEY (service_id) REFERENCES services (id),
  CONSTRAINT fk_bookings_stylist FOREIGN KEY (stylist_id) REFERENCES stylists (id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS booking_slots (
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
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS booking_notifications (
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
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS products (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(160) NOT NULL,
  sku VARCHAR(80) NOT NULL,
  stock_quantity INT UNSIGNED NOT NULL DEFAULT 0,
  low_stock_threshold INT UNSIGNED NOT NULL DEFAULT 5,
  reminder VARCHAR(255) NOT NULL DEFAULT 'Restock when stock reaches the low-stock threshold.',
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_products_sku (sku)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS admin_reports (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  original_name VARCHAR(255) NOT NULL,
  stored_name CHAR(36) NOT NULL,
  extension VARCHAR(8) NOT NULL,
  file_size BIGINT UNSIGNED NOT NULL,
  sha256 CHAR(64) NOT NULL,
  uploaded_by BIGINT UNSIGNED NOT NULL,
  uploaded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  imported_at DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_admin_reports_stored_name (stored_name),
  UNIQUE KEY uq_admin_reports_sha256 (sha256),
  CONSTRAINT fk_admin_reports_admin FOREIGN KEY (uploaded_by) REFERENCES admins (id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS clients (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(120) NOT NULL,
  rfid_uid VARCHAR(32) NOT NULL,
  loyalty_points INT UNSIGNED NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_clients_rfid_uid (rfid_uid)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS rfid_scans (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  client_id BIGINT UNSIGNED NULL,
  card_uid VARCHAR(32) NOT NULL,
  result ENUM('recognized', 'unknown') NOT NULL,
  scanned_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_rfid_scans_scanned_at (scanned_at),
  CONSTRAINT fk_rfid_scans_client FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS gallery_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  title VARCHAR(160) NOT NULL,
  client_label VARCHAR(120) NOT NULL DEFAULT '',
  caption VARCHAR(500) NOT NULL DEFAULT '',
  image_url VARCHAR(500) NOT NULL,
  stored_file VARCHAR(120) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_gallery_created (created_at, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS client_accounts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  full_name VARCHAR(120) NOT NULL,
  email VARCHAR(190) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_client_accounts_email (email)
) ENGINE=InnoDB;

INSERT IGNORE INTO admins (username, password_hash)
VALUES ('admin', '$2y$10$MPzdGJAtsHmNP1Ya4ApdROvgQVc25cGuUQ.aNvZBJ383RynuAojV6');

INSERT IGNORE INTO stylists (slug, name, role, sort_order) VALUES
  ('jennet', 'Jennet Cariño', 'Stylist · All hair services & makeup', 1),
  ('gideon', 'Gideon Cariño', 'Assistant hairdresser', 2),
  ('shane', 'Shane Cariño', 'Assistant hairdresser', 3);

INSERT IGNORE INTO services (slug, name, category, description, price, sort_order) VALUES
  ('kerabond', 'Rebond with Keratin (Kerabond)', 'Hair Services', 'Smoothing rebond treatment with keratin.', 2500, 1),
  ('rebond', 'Rebond', 'Hair Services', 'A smooth, straight finish tailored to your hair.', 1500, 2),
  ('keratin-brazilian', 'Keratin / Brazilian', 'Hair Services', 'Keratin or Brazilian smoothing treatment.', 1500, 3),
  ('color-rootings', 'Hair Color (Rootings)', 'Hair Services', 'Root color refresh to keep your color looking polished.', 400, 4),
  ('color-roots-to-end', 'Hair Color (Roots to End)', 'Hair Services', 'All-over color from roots to ends.', 500, 5),
  ('perm', 'Hair Perm', 'Hair Services', 'A perm consultation for your preferred curl and style.', 500, 6),
  ('haircut', 'Haircut', 'Hair Services', 'A clean, comfortable cut for your preferred style.', 100, 7),
  ('straightening-iron', 'Straightening Iron', 'Hair Services', 'A sleek straightening-iron finish.', 200, 8),
  ('makeup-hair', 'Makeup (with or without hair do)', 'Hair & Makeup', 'Makeup for your occasion, with or without a hair do.', 500, 9),
  ('waxing-underarm', 'Underarm Waxing', 'Waxing', 'Underarm waxing service.', 200, 10),
  ('waxing-legs-half', 'Legs Waxing (Half)', 'Waxing', 'Half-leg waxing service.', 350, 11)
ON DUPLICATE KEY UPDATE
  name = VALUES(name),
  category = VALUES(category),
  description = VALUES(description),
  price = VALUES(price),
  sort_order = VALUES(sort_order),
  is_active = 1;

INSERT IGNORE INTO service_stylists (service_id, stylist_id)
SELECT s.id, st.id FROM services s JOIN stylists st
WHERE (s.slug NOT IN ('makeup-hair', 'waxing-underarm', 'waxing-legs-half') AND st.slug IN ('jennet', 'gideon', 'shane'))
   OR (s.slug IN ('makeup-hair', 'waxing-underarm', 'waxing-legs-half') AND st.slug = 'jennet');
