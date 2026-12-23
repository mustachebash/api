#!/usr/bin/env bash
set -euo pipefail

# Disposable cluster per run. Expose only a random loopback port and never load
# development's credentials. Check TCP so we skip the image's temporary server.
db=$(docker run --rm -d -e POSTGRES_DB=api_test -e POSTGRES_PASSWORD=test \
	-p 127.0.0.1::5432 postgres:15.5-alpine3.18)
trap 'docker stop --time 2 "$db" >/dev/null' EXIT
for attempt in {1..60}; do
	if docker exec "$db" pg_isready -q -h 127.0.0.1 -U postgres -d api_test; then break; fi
	if [[ "$attempt" == 60 ]]; then echo 'Postgres did not become ready' >&2; exit 1; fi
	sleep 1
done
docker exec -i "$db" psql -q -v ON_ERROR_STOP=1 -U postgres -d api_test < test/schema.sql
port=$(docker port "$db" 5432/tcp)
[[ "$port" =~ ^127\.0\.0\.1:[0-9]+$ ]]
env -i PATH="$PATH" NODE_ENV=test LOG_LEVEL=silent TZ=UTC npm_package_version="$npm_package_version" \
	POSTGRES_HOST=127.0.0.1 POSTGRES_PORT="${port##*:}" POSTGRES_DATABASE=api_test POSTGRES_USERNAME=postgres POSTGRES_PASSWORD=test \
	JWT_SECRET=test-staff JWT_ORDER_SECRET=test-orders JWT_TICKET_SECRET=test-qr GOOGLE_IDENTITY_CLIENT_ID=test-client \
	BRAINTREE_ENV=Sandbox BRAINTREE_MERCHANT_ID=test BRAINTREE_PUBLIC_KEY=test BRAINTREE_PRIVATE_KEY=test \
	MAILGUN_DOMAIN=example.invalid MAILGUN_API_KEY=test MAILCHIMP_API_KEY=test-us1 \
	node --import tsx --test --test-timeout=90000 test/v1.test.ts
