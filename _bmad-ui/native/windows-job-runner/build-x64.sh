#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p bin
zig cc -target x86_64-windows-gnu -O2 -Wall -Wextra -std=c11 -DUNICODE -D_UNICODE \
  -o bin/bmad-ui-job-runner-x64.exe main.c -lkernel32 -luser32
