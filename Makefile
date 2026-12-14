# SchoolSync: on a machine with only Node.js 22+, Python 3.11+ and PostgreSQL 16,
#   make setup migrate seed run   starts the service, and   make test   runs all the tests.
# Settings come from the environment, or from a .env file next to this Makefile (see .env.example).

ifneq (,$(wildcard .env))
include .env
export
endif

VENV    := .venv
PYTHON  := $(VENV)/bin/python
PIP     := $(VENV)/bin/pip
PY_SYS  ?= python3
NODE    := node
BASE_URL ?= http://localhost:8000

.PHONY: help setup migrate migrate-down seed seed-term2 run test test-unit test-db test-public analyze check-env

help:     ## list the targets
	@grep -hE '^[a-z0-9-]+:.*## ' Makefile | awk -F':.*## ' '{printf "  make %-13s %s\n", $$1, $$2}'

setup:    ## install Node dependencies, and a Python venv for the seed loader and public tests
	@$(NODE) -e 'const [M,m]=process.versions.node.split(".").map(Number); if (M<22||(M===22&&m<9)) { console.error("Node.js 22.9+ is needed, found "+process.version); process.exit(1) }'
	npm ci --no-audit --no-fund
	$(PY_SYS) -m venv $(VENV)
	$(PIP) install --quiet --upgrade pip
	$(PIP) install --quiet -r tests/public/requirements.txt
	@echo "Setup done. Next: make migrate seed run"

check-env:
	@test -n "$(DATABASE_URL)" || (echo "DATABASE_URL is not set: cp .env.example .env, then edit it" && exit 1)

migrate: check-env   ## create every table the service needs (works on an empty database)
	npm run --silent migrate

migrate-down: check-env   ## undo the last migration
	npm run --silent migrate:down

seed: check-env   ## load the term 1 raw rows and register the API keys from seed/tenants.json
	$(PYTHON) seed/load_seed.py
	$(NODE) scripts/load-api-keys.js seed/tenants.json

seed-term2: check-env   ## load the term 2 rows (new marks with half marks, new admissions)
	$(PYTHON) seed/load_seed.py --term 2

run: check-env   ## start the API on http://localhost:8000 (PORT to change)
	$(NODE) src/server.js

test: test-unit test-db test-public   ## run unit tests, database tests, then the public tests

test-unit:   ## pure rule tests: no database needed
	npm run --silent test:unit

test-db:   ## tests against a real PostgreSQL at TEST_DATABASE_URL (the database is reset)
	@test -n "$(TEST_DATABASE_URL)" || (echo "TEST_DATABASE_URL is not set" && exit 1)
	@test "$(TEST_DATABASE_URL)" != "$(DATABASE_URL)" || (echo "TEST_DATABASE_URL must not be DATABASE_URL: the database tests reset it" && exit 1)
	npm run --silent test:db

test-public:   ## the starter's pytest suite, against the service running at BASE_URL
	@if curl -fsS -o /dev/null "$(BASE_URL)/healthz" 2>/dev/null; then \
		BASE_URL=$(BASE_URL) $(PYTHON) -m pytest tests/public -v; \
	else \
		echo "No service answering at $(BASE_URL): start it with 'make run' in another terminal, then 'make test-public'."; \
		exit 1; \
	fi

analyze:   ## run the checking rules over every AI suggestion and the seed files (no database)
	$(NODE) scripts/analyze-seed.js --term 1
	$(NODE) scripts/analyze-seed.js --term 2
