// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Automation script for gnome-shell-test-tool --headless against the real
// ~/.aws: state check only (no login/logout) plus a menu screenshot.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';
Gio._promisify(Shell.Screenshot.prototype, 'screenshot');
const UUID = 'aws-sso-indicator@gvsheva';
const OUT = GLib.getenv('AWS_SSO_TEST_OUT');
export const METRICS = {};
async function shot(name) {
    const s = Gio.File.new_for_path(GLib.build_filenamev([OUT, name])).replace(null, false, Gio.FileCreateFlags.NONE, null);
    await new Shell.Screenshot().screenshot(false, s);
    s.close(null);
}
let testsDone = null;

export function init() {
    testsDone = new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
        if (Main.layoutManager._startingUp)
            return GLib.SOURCE_CONTINUE;
        (async () => {
            let ind = null;
            for (let i = 0; i < 40 && !ind; i++) {
                // eslint-disable-next-line no-await-in-loop -- polling
                await Scripting.sleep(250);
                ind = Main.panel.statusArea[UUID];
            }
            console.log(`REAL aws=${ind._aws} labelMode=${ind._labelMode}`);
            for (let i = 0; i < 120 && ind._sessions.some(s => s.state === 'checking' || s.checking); i++) {
                // eslint-disable-next-line no-await-in-loop -- polling
                await Scripting.sleep(250);
            }
            console.log(`REAL STATES: ${ind._sessions.map(s => `${s.title}=${s.state}[${s.detail}]`).join(' | ')}`);
            console.log(`REAL LABEL: ${ind._label.text} | logout item sensitive=${ind._logoutAllItem.sensitive}`);
            ind.menu.open(true);
            await Scripting.sleep(600);
            await shot('B-menu.png');
            ind.menu.close();
        })().catch(e => logError(e, 'REAL CRASH')).finally(() => {
            resolve();
            Meta.exit(0);
        });
        return GLib.SOURCE_REMOVE;
    }));
}
export async function run() {
    await testsDone;
}
