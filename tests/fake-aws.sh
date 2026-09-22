#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Gregory Shevchenko
# Fake aws: STS returns a predefined result per profile; sso login/logout
# simulate writing/removing the token cache. Every call is logged together
# with the HOME and config it saw, so the tests can verify the probe HOME.
. "$(dirname "$0")/lib.sh"
log="$FAKE_AWS_LOG"; [ -n "$log" ] && echo "$(date +%T) HOME=$HOME CFG=$AWS_CONFIG_FILE :: $*" >> "$log"
cache="$HOME/.aws/sso/cache"
refreshed() {
    mk_token "$cache" "$1" 3600 8000000
    mkdir -p "$HOME/.aws/cli/cache"; echo '{"Credentials":{}}' > "$HOME/.aws/cli/cache/deadbeef.json"
    echo '{"UserId":"x","Account":"2","Arn":"arn:aws:sts::2:assumed-role/R/u"}'
}
case "$1 $2" in
  "sts get-caller-identity")
    profile=""; while [ $# -gt 0 ]; do [ "$1" = "--profile" ] && profile="$2"; shift; done
    case "$profile" in
      refreshable|mixed) refreshed "$profile"; exit 0;;
      ok-by-file) echo '{"UserId":"x","Account":"1","Arn":"arn:aws:sts::1:assumed-role/R/u"}'; exit 0;;
      slow) sleep 2; refreshed slow; exit 0;;
      dead) echo "Error when retrieving token from sso: Token has expired and refresh failed" >&2; exit 255;;
      net-error) echo "Could not connect to the endpoint URL: \"https://oidc.eu-west-1.amazonaws.com/token\"" >&2; exit 255;;
      unusable) echo "Unable to locate credentials. You can configure credentials by running \"aws configure\"." >&2; exit 253;;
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
    mk_token "$cache" "$sess" 3600 8000000
    echo "Successfully logged into Start URL: https://x.awsapps.com/start#"
    exit 0;;
  "configure export-credentials")
    profile=""; while [ $# -gt 0 ]; do [ "$1" = "--profile" ] && profile="$2"; shift; done
    case "$profile" in
      dead) echo "Unable to retrieve credentials: Error when retrieving token from sso: Token has expired and refresh failed" >&2; exit 255;;
      *) printf '{"Version":1,"AccessKeyId":"AKIAFAKE%s","SecretAccessKey":"secret-%s","SessionToken":"token-%s","Expiration":"%s"}\n' "$profile" "$profile" "$profile" "$(iso_in 3600)"; exit 0;;
    esac;;
  "sso logout")
    sleep 2
    rm -f "$HOME/.aws/sso/cache/"*.json "$HOME/.aws/cli/cache/"*.json
    echo "Successfully signed out of all SSO profiles."
    exit 0;;
  *) echo "fake aws: unsupported: $*" >&2; exit 2;;
esac
