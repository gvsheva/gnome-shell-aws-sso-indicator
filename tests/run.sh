#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Gregory Shevchenko
# Headless tests of the extension. Usage:
#   tests/run.sh          — fixtures + fake aws (tests/test-fixtures.js), LC_ALL=C.UTF-8
#   tests/run.sh real     — real ~/.aws, state check only (tests/test-real.js), current locale
# Results (log, screenshots) go to $OUT (default /tmp/aws-sso-indicator-tests).
set -u
here=$(dirname "$(readlink -f "$0")"); ext=$(dirname "$here")
uuid=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['uuid'])" "$ext/metadata.json")
OUT=${OUT:-/tmp/aws-sso-indicator-tests}; mkdir -p "$OUT"
bg=$(ls /usr/share/backgrounds/*.png /usr/share/backgrounds/*.jpg 2>/dev/null | head -1)
zip="$OUT/$uuid.shell-extension.zip"
(cd "$ext" && gnome-extensions pack . --extra-source=lib --extra-source=prefs.js \
    --schema=schemas/org.gnome.shell.extensions.aws-sso-indicator.gschema.xml --podir=po --out-dir "$OUT" --force) || exit 1
common=(gnome-shell-test-tool --headless --disable-animations --extra-filter org.gnome.Shell.Extensions --extension "$zip")
if [ "${1:-}" = real ]; then
    SHELL_BACKGROUND_IMAGE="$bg" AWS_SSO_TEST_OUT="$OUT" timeout 150 dbus-run-session -- "${common[@]}" "$here/test-real.js" > "$OUT/real.log" 2>&1
    grep -E 'REAL|JS ERROR' "$OUT/real.log" | sed 's/^GNOME Shell-Message: [0-9:.]* //'
else
    fh="$OUT/fakehome"; "$here/mkfixtures.sh" "$fh"; rm -f "$OUT/fake-aws.log"
    LC_ALL=C.UTF-8 LANGUAGE= SHELL_BACKGROUND_IMAGE="$bg" HOME="$fh" AWS_SSO_TEST_OUT="$OUT" FAKE_AWS="$here/fake-aws.sh" FAKE_AWS_LOG="$OUT/fake-aws.log" \
        timeout 200 dbus-run-session -- "${common[@]}" "$here/test-fixtures.js" > "$OUT/fixtures.log" 2>&1
    grep -E 'FAIL|RESULT|CRASH|JS ERROR' "$OUT/fixtures.log" | sed 's/^GNOME Shell-Message: [0-9:.]* //'
    echo "PASS: $(grep -c 'PASS:' "$OUT/fixtures.log")"
fi
