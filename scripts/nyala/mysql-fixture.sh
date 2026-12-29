#!/usr/bin/env bash
# MySQL 8.4 smoke fixture. No existing servers, global configuration or service manager.
#   MYSQL_BINDIR=/path/to/mysql/bin scripts/nyala/mysql-fixture.sh start /private/tmp/nyala-mysql-UNIQUE
#   scripts/nyala/mysql-fixture.sh stop|clean /private/tmp/nyala-mysql-UNIQUE
# Set MYSQL_BINDIR for all three actions. Requires Node.js and OpenSSL 3.
set +x
set -euo pipefail
umask 077
bin="${MYSQL_BINDIR:-/opt/homebrew/opt/mysql@8.4/bin}"
openssl="${OPENSSL:-/opt/homebrew/opt/openssl@3/bin/openssl}"
action="${1:-}"
dir="${2:-}"
case "$action" in
	start|stop|clean) ;;
	*) echo 'Usage: mysql-fixture.sh start|stop|clean <absolute fixture directory>' >&2; exit 2 ;;
esac
if [[ "$dir" != /* || -L "$dir" || "$dir" == *"'"* || "$dir" == *\\* || "$dir" == *$'\n'* || "$dir" == *$'\r'* || ${#dir} -gt 84 ]]; then
	echo 'Use a short absolute path without quotes or symlinks for the private socket.' >&2
	exit 2
fi
base=$(cd "$bin/.." && pwd -P)
bin="$base/bin"
stamp=nyala-mysql84-fixture-v1
socket="$dir/mysql.sock"
run() {
	env -i HOME="$dir" TMPDIR="$dir" LC_ALL=C PATH="$PATH" "$@"
}
[[ "$(run "$bin/mysqld" --no-defaults --version)" == *' 8.4.'* ]] || { echo 'Requires MySQL 8.4.' >&2; exit 2; }
server() {
	run "$bin/mysqld" --no-defaults --basedir="$base" --datadir="$dir/data" --tmpdir="$dir" \
		--bind-address=127.0.0.1 --port="$(<"$dir/port")" --socket="$socket" --pid-file="$dir/server.pid" \
		--skip-name-resolve --mysqlx=OFF --secure-file-priv=NULL --local-infile=OFF --skip-log-bin \
		--innodb-buffer-pool-size=64M --innodb-redo-log-capacity=32M --default-time-zone=+00:00 \
		--ssl-ca="$dir/ca.pem" --ssl-cert="$dir/server.pem" --ssl-key="$dir/server.key" \
		--log-error="$dir/server.log" "$@"
}
shutdown_fixture() {
	if [[ -f "$dir/server.pid" || -S "$socket" ]]; then
		run "$bin/mysqladmin" --defaults-file="$dir/admin.cnf" --no-login-paths --protocol=SOCKET --socket="$socket" shutdown
	fi
	[[ ! -e "$dir/server.pid" && ! -e "$socket" ]]
}
start_fixture() {
	server --daemonize
	for s in a b; do
		# Verify the generated CA and each reader's credentials, database and grants.
		verified=$(run "$bin/mysql" --defaults-file="$dir/$s.cnf" --no-login-paths --protocol=TCP \
			-h127.0.0.1 -P"$(<"$dir/port")" --ssl-mode=VERIFY_IDENTITY --ssl-ca="$dir/ca.pem" -NBr "nyala_$s" <<SQL
SELECT count(*) FROM marker_view CROSS JOIN events CROSS JOIN completion_probe
WHERE label = upper('$s') AND only_${s}_marker = label AND id = 9223372036854775807 AND (SELECT count(*) FROM export_rows) = 4501
AND NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'restricted_marker');
SQL
)
		[[ "$verified" == 1 ]] || { echo "Invalid MySQL fixture for $s." >&2; exit 1; }
	done
	printf 'Nyala MySQL 8.4 fixture listening on 127.0.0.1:%s in %s\n' "$(<"$dir/port")" "$dir"
}

if [[ -e "$dir" ]]; then
	if [[ ! -O "$dir" || -L "$dir/data" || ! -f "$dir/.nyala-mysql-fixture" || "$(<"$dir/.nyala-mysql-fixture")" != "$stamp" || ! -f "$dir/data/auto.cnf" ]]; then
		echo 'Not an owned Nyala fixture. Refusing to modify this directory.' >&2
		exit 2
	fi
	if [[ "$action" == start ]]; then
		start_fixture
	else
		shutdown_fixture
		if [[ "$action" == clean ]]; then
			rm -r -- "$dir"
		fi
	fi
	exit
fi

[[ "$action" == start ]] || { echo 'Fixture does not exist.' >&2; exit 2; }
mkdir -m 700 "$dir"
rollback() {
	shutdown_fixture || return
	rm -r -- "$dir"
}
trap rollback EXIT
node -e 'const s = require("node:net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });' > "$dir/port"
credentials() {
	"$openssl" rand -hex 24 > "$dir/$1.password"
	printf '[client]\nuser=%s\npassword=%s\n' "$2" "$(<"$dir/$1.password")" > "$dir/$1.cnf"
}
credentials admin root
credentials a nyala_reader_a
credentials b nyala_reader_b
credentials writer nyala_writer_a
# Only the fixture clients trust this private CA. Desktop verify-full must reject it.
{
	"$openssl" req -new -x509 -newkey rsa:2048 -nodes -keyout "$dir/ca.key" -out "$dir/ca.pem" \
		-days 2 -subj '/CN=Nyala MySQL Fixture CA' -addext 'basicConstraints=critical,CA:TRUE'
	"$openssl" req -new -newkey rsa:2048 -nodes -keyout "$dir/server.key" -subj '/CN=127.0.0.1' |
		"$openssl" x509 -req -CA "$dir/ca.pem" -CAkey "$dir/ca.key" -set_serial 2 -out "$dir/server.pem" -days 2 \
			-extfile <(printf 'subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n')
} 2>"$dir/certificate.log"
# Create the admin password before enabling TCP. The bootstrap socket is private.
server --initialize-insecure --skip-networking
server --daemonize --skip-networking
run "$bin/mysql" --no-defaults --no-login-paths --protocol=SOCKET --socket="$socket" -uroot <<SQL
ALTER USER 'root'@'localhost' IDENTIFIED BY '$(<"$dir/admin.password")';
SQL
for s in a b; do
	db="nyala_$s"
	role="nyala_reader_$s"
	run "$bin/mysql" --defaults-file="$dir/admin.cnf" --no-login-paths --protocol=SOCKET --socket="$socket" --default-character-set=utf8mb4 <<SQL
CREATE DATABASE $db;
USE $db;
CREATE TABLE source_marker(label varchar(16) NOT NULL, UNIQUE INDEX source_marker_label_idx(label));
INSERT INTO source_marker VALUES (upper('$s'));
CREATE SQL SECURITY DEFINER VIEW marker_view AS SELECT label FROM source_marker;
CREATE TABLE completion_probe(
	shared_id int DEFAULT 7 PRIMARY KEY COMMENT 'Stable id',
	only_${s}_marker varchar(16) NOT NULL,
	CHECK (shared_id > 0),
	FOREIGN KEY (only_${s}_marker) REFERENCES source_marker(label)
) COMMENT 'Catalog fixture';
INSERT INTO completion_probe VALUES (1, upper('$s'));
CREATE TABLE export_rows(n int PRIMARY KEY, note varchar(32) NOT NULL);
SET SESSION cte_max_recursion_depth=5000;
INSERT INTO export_rows WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<4501)
-- Exercise a multibyte CSV field. allow-any-unicode-next-line
SELECT n, CONCAT('=x,"雪"', CHAR(10), 'y') FROM seq;
CREATE TABLE events(id bigint PRIMARY KEY, amount decimal(31,10) NOT NULL, born date NOT NULL, seen_at datetime NOT NULL, optional varchar(32), active boolean, payload varbinary(2));
INSERT INTO events VALUES (9223372036854775807, 123456789012345678901.1234567890, '2024-02-29', '2024-02-29 09:30:00', NULL, TRUE, X'00FF');
CREATE TABLE restricted_marker(id integer);
CREATE USER '$role'@'127.0.0.1' IDENTIFIED BY '$(<"$dir/$s.password")';
GRANT SELECT ON $db.source_marker TO '$role'@'127.0.0.1';
GRANT SELECT ON $db.marker_view TO '$role'@'127.0.0.1';
GRANT SELECT ON $db.completion_probe TO '$role'@'127.0.0.1';
GRANT SELECT ON $db.export_rows TO '$role'@'127.0.0.1';
GRANT SELECT ON $db.events TO '$role'@'127.0.0.1';
CREATE TABLE $db.write_probe(id INTEGER PRIMARY KEY, name TEXT, note TEXT NULL) ENGINE=InnoDB;
INSERT INTO $db.write_probe VALUES (1, 'before', NULL);
GRANT SELECT, INSERT, UPDATE, DELETE ON $db.write_probe TO '$role'@'127.0.0.1';
SQL
done
run "$bin/mysql" --defaults-file="$dir/admin.cnf" --no-login-paths --protocol=SOCKET --socket="$socket" <<SQL
CREATE DATABASE nyala_ddl;
GRANT SELECT, INSERT, CREATE, ALTER, DROP, INDEX, CREATE VIEW, SHOW VIEW, REFERENCES ON nyala_ddl.* TO 'nyala_reader_a'@'127.0.0.1';
CREATE USER 'nyala_writer_a'@'127.0.0.1' IDENTIFIED BY '$(<"$dir/writer.password")';
CREATE TABLE nyala_a.write_denied(id INTEGER PRIMARY KEY) ENGINE=MyISAM;
GRANT SELECT, INSERT, UPDATE, DELETE ON nyala_a.write_denied TO 'nyala_reader_a'@'127.0.0.1';
GRANT SELECT, UPDATE ON nyala_a.source_marker TO 'nyala_writer_a'@'127.0.0.1';
SQL
shutdown_fixture
start_fixture
echo "$stamp" > "$dir/.nyala-mysql-fixture"
trap - EXIT
