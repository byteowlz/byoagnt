# byoagnt: bring your own agent

default:
    @just --list

# Install dependencies exactly as locked, without install scripts
install:
    bun install --frozen-lockfile --ignore-scripts

# Typecheck everything (strict TypeScript)
check:
    bunx tsc -p tsconfig.json

# Run all tests (hermetic: faux provider, temp dirs, loopback only)
test:
    bun test

# Lint (biome) plus repository rules
lint:
    bunx biome lint .
    bun scripts/lint-repo.ts

# Format in place
fmt:
    bunx biome format --write .

# Verify the vendored contract bundle is byte-identical to its pin
check-contract:
    bun scripts/check-contract.ts

# Everything a commit owes
check-all: install check-contract check lint test
    bunx biome format .

# Run the example host on loopback (prints the page URL; secret is read from the environment)
example:
    bun examples/basic/main.ts

# Run the styled chat example on loopback (prints the page URL; secret is read from the environment)
chat:
    bun examples/chat/main.ts
