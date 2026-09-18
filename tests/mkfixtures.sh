#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Gregory Shevchenko
# Creates a fake HOME with ~/.aws/config and a token cache in various states.
FH="$1"; here=$(dirname "$(readlink -f "$0")")
. "$here/lib.sh"
rm -rf "$FH"; mkdir -p "$FH/.aws/sso/cache"; cp "$here/fixtures/aws-config" "$FH/.aws/config"
c="$FH/.aws/sso/cache"
mk_token "$c" ok-by-file 3600 8000000
mk_token "$c" refreshable -300 8000000
mk_token "$c" dead -300 8000000
mk_token "$c" reg-expired -300 -300
mk_token "$c" net-error -300 8000000
mk_token "$c" login-only -300 8000000
mk_token "$c" mixed -300 8000000
mk_token "$c" unusable -300 8000000
mk_token "$c" slow -300 8000000
mk_token "$c" "quoted name" 3600 8000000
mk_legacy_token "$c" "https://legacy.awsapps.com/start" 3600
