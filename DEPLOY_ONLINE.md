# Put Jen's Salon online (website + PHP API + MySQL + ESP32)

GitHub Pages can only serve static files, so the PHP API and MySQL database need a PHP host.
Pick any host that offers **PHP 8+, MySQL, and HTTPS** (a free tier is fine to start). Check that the
host lets scripts call the API without a browser-only JavaScript challenge page, because the ESP32 cannot pass one.

## 1. Build the package (on this PC)
```powershell
powershell -ExecutionPolicy Bypass -File deploy\build-deploy-package.ps1
```
This creates `deploy-package.zip` (kept out of Git because it holds your RFID key).

## 2. On the hosting account
1. Create a **MySQL database + user** in the control panel. Note the host name, database name, user and password.
2. Open **phpMyAdmin** for that database and import `database/jen_salon_hosted.sql` from the package.
3. Extract the ZIP locally. Upload the site files to the web root (usually `htdocs` or `public_html`). Keep the ZIP and database SQL outside the web root.
4. Edit `api/config.local.php` on the server and fill in the database host / name / user / password.
   `rfid_api_key` is already filled in to match the ESP32 firmware.
5. Open `https://YOUR-DOMAIN/api/index.php?route=health` and confirm it shows `{"ok":true,...}`.

## 3. Point the GitHub Pages website at the online API
Edit `site-config.js` in the repository:
```js
window.SALON_CONFIG = { apiBase: 'https://YOUR-DOMAIN/api/index.php' };
```
Commit and push. The website then reads and writes the online MySQL database (bookings, gallery, client accounts, inventory, RFID).
The first online admin sign-in forces you to replace the default `1234` password.

## 4. Point the ESP32 at the online API
In `firmware/SalonRfidReader/secrets.h` set:
```cpp
static const char *ONLINE_API_BASE_URL = "https://YOUR-DOMAIN/api/index.php";
```
In the same header, define SALON_API_ROOT_CA as the PEM string for the public root CA used by your host. Re-flash. A configured online reader uses that endpoint exclusively, so a public outage cannot redirect attendance to the local database.
Use the same MySQL database for everything by keeping the ESP32 on the online URL.
