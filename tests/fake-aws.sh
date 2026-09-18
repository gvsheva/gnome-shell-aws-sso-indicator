#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Gregory Shevchenko
# Fake aws: STS returns a predefined result per profile; sso login/logout
# simulate writing/removing the token cache.
log="$FAKE_AWS_LOG"; [ -n "$log" ] && echo "$(date +%T) HOME=$HOME CFG=$AWS_CONFIG_FILE :: $*" >> "$log"
cache="$HOME/.aws/sso/cache"
mk() { h=$(printf '%s' "$1" | sha1sum | cut -d' ' -f1); e=$(date -u -d "@$(( $(date +%s) + $2 ))" +%Y-%m-%dT%H:%M:%SZ); r=$(date -u -d "@$(( $(date +%s) + 8000000 ))" +%Y-%m-%dT%H:%M:%SZ); printf '{"startUrl":"https://x.awsapps.com/start#","region":"eu-west-1","accessToken":"t","expiresAt":"%s","refreshToken":"r","registrationExpiresAt":"%s"}\n' "$e" "$r" > "$cache/$h.json"; }
case "$1 $2" in
  "sts get-caller-identity")
    profile=""; while [ $# -gt 0 ]; do [ "$1" = "--profile" ] && profile="$2"; shift; done
    case "$profile" in
      refreshable) mk refreshable 3600; mkdir -p "$HOME/.aws/cli/cache"; echo '{"Credentials":{}}' > "$HOME/.aws/cli/cache/deadbeef.json"; echo '{"UserId":"x","Account":"2","Arn":"arn:aws:sts::2:assumed-role/R/u"}'; exit 0;;
      dead) echo "Error when retrieving token from sso: Token has expired and refresh failed" >&2; exit 255;;
      net-error) echo "Could not connect to the endpoint URL: \"https://oidc.eu-west-1.amazonaws.com/token\"" >&2; exit 255;;
      *) echo "unexpected profile $profile" >&2; exit 1;;
    esac;;
  "sso login")
    sess=""; while [ $# -gt 0 ]; do [ "$1" = "--sso-session" ] && sess="$2"; shift; done
    echo "Attempting to automatically open the SSO authorization page in your default browser."
    echo "If the browser does not open or you wish to use a different device to authorize this request, open the following URL:"
    echo ""
    echo "https://oidc.eu-west-1.amazonaws.com/authorize?response_type=code&client_id=abc&state=xyz"
    echo ""
    sleep 3
    if [ "$sess" = "missing" ]; then echo "Error: simulated failure" >&2; exit 1; fi
    mk "$sess" 3600
    echo "Successfully logged into Start URL: https://x.awsapps.com/start#"
    exit 0;;
  "sso logout")
    sleep 2
    rm -f "$HOME/.aws/sso/cache/"*.json "$HOME/.aws/cli/cache/"*.json
    echo "Successfully signed out of all SSO profiles."
    exit 0;;
  *) echo "fake aws: unsupported: $*" >&2; exit 2;;
esac
