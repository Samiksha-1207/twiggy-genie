#!/bin/sh
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
npx tsx --env-file=.env src/server.ts
