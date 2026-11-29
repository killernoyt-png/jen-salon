# Put Jen's Salon online (website + PHP API + MySQL + ESP32)

This repository is deployed with GitHub Pages for the static website and Railway for the PHP API and MySQL database. The current Railway API endpoint is `https://api-production-2fbbd902.up.railway.app/api/index.php`.

GitHub Pages can only serve static files, so the PHP API and MySQL database need a PHP host.
Pick any host that offers **PHP 8+, MySQL, and HTTPS** (a free tier is fine to start). Check that the
host lets scripts call the API without a browser-only JavaScript challenge page, because the ESP32 cannot pass one.

## Railway deployment

The Railway project contains an `api` service connected to `killernoyt-png/jen-salon` on the `main` branch and a MySQL service. Railway injects the MySQL connection variables into the API service. The API container imports `database/jen_salon.sql` on startup and serves the health check at `/api/index.php?route=health`.

The GitHub Pages configuration in `site-config.js` points the browser to the Railway API. Pushes to `main` rebuild the API service after the repository source is connected in Railway.

## 1. Build the package for another host (on this PC)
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
Set `ONLINE_API_BASE_URL` to the public API URL in `firmware/SalonRfidReader/secrets.h`, then re-flash. The reader uses the configured online endpoint first so it shares the Railway database with the website.
Use the same MySQL database for everything by keeping the ESP32 on the online URL.
