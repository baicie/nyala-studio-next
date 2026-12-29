#!/usr/bin/env bash
# PostgreSQL 17 smoke fixture. Never invokes a package manager or uses the default cluster.
#   scripts/nyala/pg-fixture.sh start /private/tmp/nyala-pg-UNIQUE
#   scripts/nyala/pg-fixture.sh stop|clean /private/tmp/nyala-pg-UNIQUE
# Use PG_BINDIR and OPENSSL to override the Homebrew paths. Requires Node.js.
set +x
set -euo pipefail
umask 077

bin="${PG_BINDIR:-/opt/homebrew/opt/postgresql@17/bin}"
openssl="${OPENSSL:-/opt/homebrew/opt/openssl@3/bin/openssl}"
action="${1:-}"
dir="${2:-}"
case "$action" in
	start|stop|clean) ;;
	*) echo 'Usage: pg-fixture.sh start|stop|clean <absolute fixture directory>' >&2; exit 2 ;;
esac
if [[ "$dir" != /* || "$dir" == *"'"* || "$dir" == *:* || "$dir" == *\\* || "$dir" == *$'\n'* || "$dir" == *$'\r'* || -L "$dir" ]]; then
	echo 'Use an absolute local directory without quotes, separators or symlinks.' >&2
	exit 2
fi
[[ "$("$bin/postgres" --version)" == *' 17.'* ]] || { echo 'Requires PostgreSQL 17.' >&2; exit 2; }
cluster="$dir/cluster"
stamp=nyala-pg17-fixture-v1
ctl() {
	env -i LC_ALL=C PATH="$PATH" "$bin/pg_ctl" -D "$cluster" -w "$@"
}

if [[ -e "$dir" ]]; then
	# Never stop or remove an arbitrary data directory, even when PGDATA is set.
	if [[ ! -O "$dir" || -L "$cluster" || ! -f "$dir/.nyala-pg-fixture" || "$(<"$dir/.nyala-pg-fixture")" != "$stamp" || "$(<"$cluster/PG_VERSION")" != 17 ]]; then
		echo 'Not an owned Nyala fixture. Refusing to modify this directory.' >&2
		exit 2
	fi
	if [[ "$action" == start ]]; then
		ctl -l "$dir/server.log" start
	else
		if [[ -f "$cluster/postmaster.pid" ]]; then
			ctl -m fast stop
		fi
		if [[ "$action" == clean ]]; then
			rm -r -- "$dir"
		fi
	fi
	exit
fi

[[ "$action" == start ]] || { echo 'Fixture does not exist.' >&2; exit 2; }
mkdir -m 700 "$dir"
rollback() {
	if [[ -f "$cluster/postmaster.pid" ]]; then
		ctl -m fast stop || return
	fi
	rm -r -- "$dir"
}
trap rollback EXIT
mkdir "$dir/socket"
port=$(node -e 'const s = require("node:net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });')
echo "$port" > "$dir/port"
for suffix in admin a b; do
	"$openssl" rand -hex 24 > "$dir/$suffix.password"
done
env -i LC_ALL=C PATH="$PATH" "$bin/initdb" -D "$cluster" -U nyala_test_admin --pwfile="$dir/admin.password" \
	--auth-host=scram-sha-256 --auth-local=scram-sha-256 --locale=C --encoding=UTF8 --no-instructions > "$dir/init.log"
# Trust only in this fixture's verification process. The desktop must reject the certificate.
"$openssl" req -new -x509 -newkey rsa:2048 -nodes -keyout "$cluster/server.key" -out "$cluster/server.crt" \
	-days 2 -subj /CN=localhost -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' \
	-addext 'extendedKeyUsage=serverAuth' -addext 'basicConstraints=critical,CA:FALSE' 2>"$dir/certificate.log"
cat >> "$cluster/postgresql.conf" <<CONF
listen_addresses = '127.0.0.1'
port = $port
unix_socket_directories = '$dir/socket'
unix_socket_permissions = 0700
password_encryption = 'scram-sha-256'
ssl = on
log_statement = 'none'
log_min_error_statement = 'panic'
timezone = 'UTC'
CONF

printf '127.0.0.1:%s:*:nyala_test_admin:%s\n' "$port" "$(<"$dir/admin.password")" > "$dir/pgpass"
for s in a b; do
	printf '127.0.0.1:%s:nyala_%s:nyala_reader_%s:%s\n' "$port" "$s" "$s" "$(<"$dir/$s.password")" >> "$dir/pgpass"
done
ctl -l "$dir/server.log" start
run_sql() {
	env -i LC_ALL=C PATH="$PATH" PGPASSFILE="$dir/pgpass" PGSSLMODE=verify-full PGSSLROOTCERT="$cluster/server.crt" \
		"$bin/psql" -qXwAt -h 127.0.0.1 -p "$port" -U "$1" -d "$2" -v ON_ERROR_STOP=1 -v VERBOSITY=terse
}

for s in a b; do
	db="nyala_$s"
	role="nyala_reader_$s"
	run_sql nyala_test_admin postgres <<SQL
CREATE ROLE $role LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '$(<"$dir/$s.password")';
ALTER ROLE $role SET default_transaction_read_only = on;
CREATE DATABASE $db;
REVOKE ALL ON DATABASE $db FROM PUBLIC;
GRANT CONNECT ON DATABASE $db TO $role;
SQL
	run_sql nyala_test_admin "$db" <<SQL
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA analytics;
CREATE SCHEMA hidden;
CREATE TABLE public.source_marker(label text NOT NULL);
INSERT INTO public.source_marker VALUES (upper('$s'));
CREATE UNIQUE INDEX source_marker_label_idx ON public.source_marker(label);
CREATE VIEW public.marker_view AS SELECT label FROM public.source_marker;
CREATE TABLE public.completion_probe(shared_id integer PRIMARY KEY DEFAULT 7 CHECK (shared_id > 0), only_${s}_marker text NOT NULL REFERENCES public.source_marker(label));
COMMENT ON TABLE public.completion_probe IS 'Catalog fixture';
COMMENT ON COLUMN public.completion_probe.shared_id IS 'Stable id';
INSERT INTO public.completion_probe VALUES (1, upper('$s'));
CREATE TABLE analytics.events (id bigint PRIMARY KEY, amount numeric(31,10) NOT NULL, born date NOT NULL, seen_at timestamptz NOT NULL, optional text, active boolean, payload bytea);
INSERT INTO analytics.events VALUES (9223372036854775807, 123456789012345678901.1234567890, '2024-02-29', '2024-02-29 17:30:00+08', NULL, TRUE, decode('00ff','hex'));
CREATE INDEX events_amount_idx ON analytics.events(amount);
CREATE VIEW analytics.event_view AS SELECT id, amount FROM analytics.events;
CREATE TABLE hidden.redacted(id integer);
CREATE TABLE public.restricted_marker(id integer);
GRANT USAGE ON SCHEMA public, analytics TO $role;
GRANT SELECT ON public.source_marker, public.marker_view, public.completion_probe, analytics.events, analytics.event_view TO $role;
CREATE TABLE public.write_probe(id INTEGER PRIMARY KEY, name TEXT, note TEXT NULL);
INSERT INTO public.write_probe VALUES (1, 'before', NULL);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.write_probe TO $role;
SQL
	verified=$(run_sql "$role" "$db" <<SQL
SELECT count(*) FROM public.marker_view CROSS JOIN analytics.event_view CROSS JOIN public.completion_probe
WHERE label = upper('$s') AND only_${s}_marker = label AND id = 9223372036854775807 AND current_setting('transaction_read_only') = 'on'
AND NOT has_table_privilege('public.source_marker','INSERT') AND NOT has_table_privilege('public.restricted_marker','SELECT');
SQL
)
	[[ "$verified" == 1 ]] || { echo "Invalid fixture permissions or content for $db." >&2; exit 1; }
done
# DDL regression owns this empty schema only. The catalog tables above stay protected.
run_sql nyala_test_admin nyala_a <<SQL
CREATE SCHEMA nyala_ddl AUTHORIZATION nyala_reader_a;
SQL
echo "$stamp" > "$dir/.nyala-pg-fixture"
trap - EXIT
printf 'Nyala PostgreSQL 17 fixture listening on 127.0.0.1:%s in %s\n' "$port" "$dir"
