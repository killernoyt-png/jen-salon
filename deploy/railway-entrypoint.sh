#!/bin/sh
set -eu

initialize_database() {
  if [ -z "${MYSQLHOST:-}" ]; then
    echo "Railway MySQL host is not configured" >&2
    return 0
  fi

  export MYSQLPORT="${MYSQLPORT:-3306}"
  export MYSQLDATABASE="${MYSQLDATABASE:-jen_salon}"
  export MYSQLUSER="${MYSQLUSER:-root}"
  echo "Initializing MySQL at ${MYSQLHOST}:${MYSQLPORT}/${MYSQLDATABASE} as ${MYSQLUSER}"

  i=0
  until mysqladmin ping --protocol=TCP --ssl=0 --connect-timeout=2 -h "$MYSQLHOST" -P "$MYSQLPORT" -u "$MYSQLUSER" -p"$MYSQLPASSWORD" --silent; do
    i=$((i + 1))
    if [ "$i" -eq 1 ]; then
      mysqladmin ping --protocol=TCP --ssl=0 --connect-timeout=2 -h "$MYSQLHOST" -P "$MYSQLPORT" -u "$MYSQLUSER" -p"$MYSQLPASSWORD" 2>&1 | head -c 240 >&2 || true
      echo "MySQL readiness check failed; retrying" >&2
    fi
    if [ "$i" -ge 30 ]; then
      echo "MySQL did not become ready in time; the API will remain available while it retries on restart" >&2
      return 0
    fi
    sleep 2
  done

  sed -e '/^[[:space:]]*CREATE DATABASE[[:space:]]/d' \
      -e '/^[[:space:]]*USE[[:space:]]/d' \
      /var/www/html/database/jen_salon.sql \
    | mysql --ssl=0 -h "$MYSQLHOST" -P "$MYSQLPORT" -u "$MYSQLUSER" -p"$MYSQLPASSWORD" "$MYSQLDATABASE"
}

mkdir -p /var/www/html/uploads/gallery
if [ ! -f /var/www/html/uploads/gallery/.htaccess ]; then
  printf '%s\n' 'Options -Indexes' '<FilesMatch "\\.(?i:php|phtml|php3|php4|php5|phar)$">' '    Require all denied' '</FilesMatch>' > /var/www/html/uploads/gallery/.htaccess
fi

"$@" &
apache_pid=$!
initialize_database
wait "$apache_pid"

