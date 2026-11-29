# Jen's Salon portal

The client booking page, administrator dashboard, PHP API, MySQL schema, and ESP32 RFID reader all use the same Laragon-hosted salon database.

## Install in Laragon

1. This setup is copied to `C:\laragon\www\jen-salon`. If you move the project, copy it to that path in Laragon's `www` directory.
2. Start **Apache** and **MySQL** in Laragon.
3. Import `database\jen_salon.sql` using Laragon's database UI or run:

   ```powershell
   cmd.exe /c 'C:\laragon\bin\mysql\mysql-8.4.3-winx64\bin\mysql.exe -u root < C:\laragon\www\jen-salon\database\jen_salon.sql'
   ```

   If your MySQL root account has a password, add `-p` and enter it when prompted.
4. If needed, edit `api\config.php` for the local MySQL host, database, username, and password. Defaults are database `jen_salon`, user `root`, and an empty password.
5. Open `http://localhost/jen-salon/client-dashboard.html`. Do not open the HTML with `file://`; API requests need Apache/PHP.
6. The admin dashboard is part of the client portal page but hidden from the client homepage. Choose the discreet **Staff access** footer link to open it, then sign in with username `admin`, password `1234`. The **Admin** button opens it from client pages. Change the default password from the dashboard before making the site accessible outside your computer.

The SQL file inserts example product rows so low-stock reminders can be seen. Replace their SKU and quantities with a physical stock count. No sample bookings or income are inserted. Daily/monthly income counts only bookings marked **Paid**, using the amount collected on the date the payment was recorded, and excludes cancelled bookings.

## API

The browser and RFID device share `api\index.php`:

| Route | Method | Purpose |
|---|---|---|
| `?route=health` | GET | API/database health |
| `?route=services` | GET | Active service catalog and available stylists |
| `?route=stylists` | GET | Active stylists |
| `?route=bookings` | POST | Save client booking requests |
| `?route=admin/session` | GET | Admin session and CSRF token |
| `?route=admin/login` | POST | Admin sign-in |
| `?route=admin/summary` | GET | Daily/monthly paid income and booking counts |
| `?route=admin/bookings` | GET | Recent booking list |
| `?route=admin/report-data` | GET | Full bookings, paid-income summary, and inventory for reports |
| `?route=admin/bookings/update` | POST | Update booking/payment status and collected amount |
| `?route=admin/products` | GET | Inventory and low-stock reminders |
| `?route=admin/products/stock` | POST | Update product quantity |
| `?route=admin/reports` | GET | List uploaded admin reports |
| `?route=admin/reports/upload` | POST | Archive a Word, PDF, or Excel report |
| `?route=admin/reports/download&id=<id>` | GET | Download an archived report |
| `?route=admin/reports/import` | POST | Import validated rows from the CSV template |
| `?route=admin/password` | POST | Change the signed-in admin password |
| `?route=admin/logout` | POST | End the admin session |
| `?route=rfid/scan` | POST | Authenticate and record an RFID card scan |

Admin endpoints require a PHP session and CSRF token. The default admin password is stored as a PHP password hash; importing the SQL again will not overwrite a changed password.

The admin report area downloads only the dashboard totals—income today, income this month, bookings today, and pending bookings—as `.xlsx` and `.docx`; the PDF option opens the browser print dialog, where **Save as PDF** creates the file. Uploaded files (up to 10 MB) are stored outside direct web access and can be downloaded by signed-in admins. Only the provided `database\report-import-template.csv` can update bookings or stock. Fill it in Excel, save as CSV, upload it, review the preview, and explicitly confirm the import. Word, PDF, and `.xls`/`.xlsx` uploads are archived but are not parsed into salon records.

## ESP32 and MFRC522 wiring

Install the **MFRC522** Arduino library. This sketch uses the ESP32 VSPI pins:

| MFRC522 | ESP32 Dev Module |
|---|---|
| SDA / SS | GPIO 5 |
| SCK | GPIO 18 |
| MOSI | GPIO 23 |
| MISO | GPIO 19 |
| RST | GPIO 22 |
| 3.3V | 3V3 |
| GND | GND |

Use **3.3V**, not 5V, for the MFRC522. In `firmware\SalonRfidReader\SalonRfidReader.ino`, set your Wi-Fi credentials, your salon PC's LAN IP in `API_URL`, and a long random `RFID_API_KEY`. Set the same key in the Laragon/Apache environment variable `SALON_RFID_API_KEY` and restart Apache. If you do not set the server key, RFID scans are deliberately rejected.

Register a card UID in `clients` before scanning; the scanner prints the UID and HTTP response in the Arduino Serial Monitor. Example (replace both values):

```sql
INSERT INTO jen_salon.clients (name, rfid_uid) VALUES ('Client name', '04A1B2C3D4');
```

For scans from another device on the LAN, allow Apache through Windows Firewall and use `http://<salon-PC-LAN-IP>/jen-salon/api/index.php?route=rfid/scan`. The PHP API key is a shared-device credential; use a private salon network and HTTPS for deployments beyond a trusted LAN.
