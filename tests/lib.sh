# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Gregory Shevchenko
# Shared by fake-aws.sh and mkfixtures.sh: token cache files for the tests.
sha1() { printf '%s' "$1" | sha1sum | cut -d' ' -f1; }
iso_in() { date -u -d "@$(( $(date +%s) + $1 ))" +%Y-%m-%dT%H:%M:%SZ; }
# mk_token CACHE_DIR SESSION EXPIRES_IN_SEC REGISTRATION_EXPIRES_IN_SEC
# A token the CLI could refresh: all four fields botocore requires are there.
mk_token() {
    printf '{"startUrl":"https://x.awsapps.com/start#","region":"eu-west-1","accessToken":"t","expiresAt":"%s","clientId":"c","clientSecret":"s","refreshToken":"r","registrationExpiresAt":"%s"}\n' \
        "$(iso_in "$3")" "$(iso_in "$4")" > "$1/$(sha1 "$2").json"
}
# mk_legacy_token CACHE_DIR START_URL EXPIRES_IN_SEC — no refresh fields at all.
mk_legacy_token() {
    printf '{"startUrl":"%s","region":"eu-west-1","accessToken":"t","expiresAt":"%s"}\n' \
        "$2" "$(iso_in "$3")" > "$1/$(sha1 "$2").json"
}
