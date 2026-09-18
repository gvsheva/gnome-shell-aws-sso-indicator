#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Gregory Shevchenko
# Creates a fake HOME with ~/.aws/config and a token cache in various states.
FH="$1"; here=$(dirname "$(readlink -f "$0")")
rm -rf "$FH"; mkdir -p "$FH/.aws/sso/cache"; cp "$here/fixtures/aws-config" "$FH/.aws/config"
mk() { h=$(printf '%s' "$1" | sha1sum | cut -d' ' -f1); e=$(date -u -d "@$(( $(date +%s) + $2 ))" +%Y-%m-%dT%H:%M:%SZ); r=$(date -u -d "@$(( $(date +%s) + $3 ))" +%Y-%m-%dT%H:%M:%SZ); printf '{"startUrl":"https://x.awsapps.com/start#","region":"eu-west-1","accessToken":"t","expiresAt":"%s","refreshToken":"r","registrationExpiresAt":"%s"}\n' "$e" "$r" > "$FH/.aws/sso/cache/$h.json"; }
mk ok-by-file 3600 8000000; mk refreshable -300 8000000; mk dead -300 8000000; mk reg-expired -300 -300; mk net-error -300 8000000
h=$(printf '%s' "https://legacy.awsapps.com/start" | sha1sum | cut -d' ' -f1); e=$(date -u -d "@$(( $(date +%s) + 3600 ))" +%Y-%m-%dT%H:%M:%SZ); printf '{"startUrl":"https://legacy.awsapps.com/start","region":"eu-west-1","accessToken":"t","expiresAt":"%s"}\n' "$e" > "$FH/.aws/sso/cache/$h.json"
