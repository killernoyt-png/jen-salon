#!/bin/sh
set -eu

if [ -n "${MYSQLHOST:-}" ] && [ -n "${MYSQLPASSWORD:-}" ]; then
  export MYSQLPORT="${MYSQLPORT:-3306}"
  export MYSQLDATABASE="${MYSQLDATABASE:-jen_salon}"
  export MYSQLUSER="${MYSQLUSER:-root}"

  i=0
  until mysqladmin ping -h "$MYSQLHOST" -P "$MYSQLPORT" -u "$MYSQLUSER" -p"$MYSQLPASSWORD" --silent; do
    i=$((i + 1))
    if [ "$i" -ge 30 ]; then
      echo "MySQL did not become ready in time" >&2
      exit 1
    fi
    sleep 2
  done

  sed -e '/^[[:space:]]*CREATE DATABASE[[:space:]]/d' \
      -e '/^[[:space:]]*USE[[:space:]]/d' \
      /var/www/html/database/jen_salon.sql \
    | mysql -h "$MYSQLHOST" -P "$MYSQLPORT" -u "$MYSQLUSER" -p"$MYSQLPASSWORD" "$MYSQLDATABASE"
fi

exec "$@"
