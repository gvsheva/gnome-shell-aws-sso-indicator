#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Gregory Shevchenko
# Headless tests of the extension. Usage:
#   tests/run.sh          — fixtures + fake aws (tests/test-fixtures.js), LC_ALL=C.UTF-8
#   tests/run.sh real     — real ~/.aws, state check only (tests/test-real.js), current locale
# Results (log, screenshots) go to $OUT (default /tmp/aws-sso-indicator-tests).
# Exits non-zero when a check fails, the shell crashes or the run times out.
set -u
here=$(dirname "$(readlink -f "$0")"); ext=$(dirname "$here")
uuid=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['uuid'])" "$ext/metadata.json")
OUT=${OUT:-/tmp/aws-sso-indicator-tests}; mkdir -p "$OUT"
bg=$(ls /usr/share/backgrounds/*.png /usr/share/backgrounds/*.jpg 2>/dev/null | head -1)
make -s -C "$ext" pack OUTDIR="$OUT" || exit 1
zip="$OUT/$uuid.shell-extension.zip"
common=(gnome-shell-test-tool --headless --disable-animations --extra-filter org.gnome.Shell.Extensions --extension "$zip")
if [ "${1:-}" = real ]; then
    SHELL_BACKGROUND_IMAGE="$bg" AWS_SSO_TEST_OUT="$OUT" timeout 150 dbus-run-session -- "${common[@]}" "$here/test-real.js" > "$OUT/real.log" 2>&1
    rc=$?
    grep -E 'REAL|JS ERROR' "$OUT/real.log" | sed 's/^GNOME Shell-Message: [0-9:.]* //'
    exit $rc
fi
fh="$OUT/fakehome"; "$here/mkfixtures.sh" "$fh"; rm -f "$OUT/fake-aws.log"
LC_ALL=C.UTF-8 LANGUAGE= SHELL_BACKGROUND_IMAGE="$bg" HOME="$fh" AWS_SSO_TEST_OUT="$OUT" FAKE_AWS="$here/fake-aws.sh" FAKE_AWS_LOG="$OUT/fake-aws.log" \
    timeout 300 dbus-run-session -- "${common[@]}" "$here/test-fixtures.js" > "$OUT/fixtures.log" 2>&1
rc=$?
grep -E 'FAIL|RESULT|CRASH|JS ERROR' "$OUT/fixtures.log" | sed 's/^GNOME Shell-Message: [0-9:.]* //'
echo "PASS: $(grep -c 'PASS:' "$OUT/fixtures.log")"
# The verdict is in the log: the shell's own exit status is not reliable
# after Meta.exit(), only a timeout (124) is.
if [ $rc -eq 124 ] || ! grep -q 'RESULT: ALL PASSED' "$OUT/fixtures.log"; then
    echo "headless tests failed (exit status $rc); see $OUT/fixtures.log" >&2
    exit 1
fi
exit 0
