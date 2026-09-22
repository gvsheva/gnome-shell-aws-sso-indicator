#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Gregory Shevchenko
# Offscreen test of prefs.js (tests/test-prefs.js) on a Broadway display with
# an isolated GSettings keyfile and the fixture config. Needs gtk4-broadwayd
# and the GNOME Shell extensions service resources (/usr/share/gnome-shell).
set -u
here=$(dirname "$(readlink -f "$0")"); ext=$(dirname "$here")
uuid=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['uuid'])" "$ext/metadata.json")
OUT=${OUT:-/tmp/aws-sso-indicator-tests}; work="$OUT/prefs"
rm -rf "$work"; mkdir -p "$work/gnome-shell/extensions" "$work/config/glib-2.0/settings"
ln -s "$ext" "$work/gnome-shell/extensions/$uuid"
cat > "$work/config/glib-2.0/settings/keyfile" <<KEYS
[org/gnome/shell/extensions/aws-sso-indicator]
hidden-sessions=['stale-name-not-in-config', 'dead']
KEYS
display=":$(( 7 + RANDOM % 50 ))"
gtk4-broadwayd "$display" >/dev/null 2>&1 &
broadway=$!
sleep 1
LC_ALL=C.UTF-8 LANGUAGE= GDK_BACKEND=broadway BROADWAY_DISPLAY="$display" \
    GSETTINGS_BACKEND=keyfile XDG_CONFIG_HOME="$work/config" \
    AWS_CONFIG_FILE="$here/fixtures/aws-config" AWS_SSO_EXT_PATH="$work/gnome-shell/extensions/$uuid" AWS_SSO_TEST_WORK="$work" \
    GI_TYPELIB_PATH=/usr/lib/gnome-shell/girepository-1.0 LD_LIBRARY_PATH=/usr/lib/gnome-shell \
    timeout 60 gjs -m "$here/test-prefs.js" > "$work/prefs.log" 2>&1
rc=$?
kill "$broadway" 2>/dev/null
grep -E '^(FAIL|RESULT)|JS ERROR' "$work/prefs.log"
echo "PASS: $(grep -c '^PASS:' "$work/prefs.log")"
if [ $rc -ne 0 ] || ! grep -q 'RESULT: ALL PASSED' "$work/prefs.log"; then
    echo "prefs test failed (exit status $rc); see $work/prefs.log" >&2
    exit 1
fi
