// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Automation script for gnome-shell-test-tool --headless: exercises the
// extension against a fake HOME (tests/mkfixtures.sh) with a fake aws
// (tests/fake-aws.sh). Run it with tests/run.sh.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import Meta from 'gi://Meta';
import Clutter from 'gi://Clutter';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot');

const UUID = 'aws-sso-indicator@gvsheva';
const OUT = GLib.getenv('AWS_SSO_TEST_OUT');
const FAKE_AWS = GLib.getenv('FAKE_AWS');
const EXT_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'gnome-shell', 'extensions', UUID]);
export const METRICS = {};
const failures = [];

function check(cond, msg) {
    console.log(`${cond ? 'PASS' : 'FAIL'}: ${msg}`);
    if (!cond)
        failures.push(msg);
}

function openSettings() {
    const source = Gio.SettingsSchemaSource.new_from_directory(
        GLib.build_filenamev([EXT_DIR, 'schemas']), Gio.SettingsSchemaSource.get_default(), false);
    return new Gio.Settings({settings_schema: source.lookup('org.gnome.shell.extensions.aws-sso-indicator', true)});
}

async function shot(name) {
    const file = Gio.File.new_for_path(GLib.build_filenamev([OUT, name]));
    const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
    await new Shell.Screenshot().screenshot(false, stream);
    stream.close(null);
}

function dump(ind) {
    return ind._sessions.map(s => `${s.name}=${s.state}[${s.detail}]`).join(' ');
}

async function settle(ind) {
    for (let i = 0; i < 60; i++) {
        if (!ind._sessions.some(s => ['checking', 'login', 'logout'].includes(s.state) || s.checking))
            break;
        await Scripting.sleep(250);
    }
}

function byName(ind) {
    return Object.fromEntries(ind._sessions.map(s => [s.name, s]));
}

// The tests start from init(): startup-complete fires before the script is
// imported, so the state is polled with a timer. run() (called by the shell
// only if the perf helper shows up) just waits for them to finish — otherwise
// the shell would exit immediately.
let testsDone = null;

export function init() {
    const settings = openSettings();
    settings.set_string('aws-path', FAKE_AWS);
    settings.set_int('check-interval-minutes', 1);
    Gio.Settings.sync();
    testsDone = new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            if (Main.layoutManager._startingUp)
                return GLib.SOURCE_CONTINUE;
            runTests(settings).catch(e => {
                logError(e, 'TEST CRASHED');
                failures.push('crash');
            }).finally(() => {
                console.log(failures.length ? `RESULT: ${failures.length} FAILED` : 'RESULT: ALL PASSED');
                resolve();
                Meta.exit(failures.length ? Meta.ExitCode.ERROR : Meta.ExitCode.SUCCESS);
            });
            return GLib.SOURCE_REMOVE;
        });
    });
}

export async function run() {
    await testsDone;
}

async function runTests(settings) {
    let ind = null;
    for (let i = 0; i < 40 && !ind; i++) {
        await Scripting.sleep(250);
        ind = Main.panel.statusArea[UUID];
    }
    check(!!ind, 'indicator is in the panel');
    await settle(ind);
    console.log('STATES: ' + dump(ind));
    let st = byName(ind);
    check(ind._aws === FAKE_AWS, `aws from GSettings: ${ind._aws}`);
    check(Object.keys(st).length === 7, `7 sessions (6 sso-session + 1 legacy), got ${Object.keys(st).length}`);
    check(st['ok-by-file']?.state === 'ok', 'ok-by-file → ok without STS');
    check(st['refreshable']?.state === 'ok', 'refreshable → STS refreshed → ok');
    check(st['refreshable']?.title === 'refreshable (refreshable-second)', `title includes the second profile: ${st['refreshable']?.title}`);
    check(st['dead']?.state === 'expired', 'dead → STS: refresh failed → expired');
    check(st['reg-expired']?.state === 'expired', 'reg-expired → expired without STS');
    check(st['missing']?.state === 'missing', 'missing → missing');
    check(st['net-error']?.state === 'unknown', 'net-error → unknown');
    check(st['legacy-a']?.state === 'ok' && st['legacy-a']?.profiles.join() === 'legacy-a,legacy-b', 'legacy profiles grouped by start_url → ok');
    check(ind._label.text.startsWith('AWS · ') && ind._label.text.includes('dead'), `panel label: ${ind._label.text}`);
    check(ind._icon.style_class.includes('aws-sso-bad'), `icon class: ${ind._icon.style_class}`);
    const probeLink = GLib.build_filenamev([GLib.get_user_cache_dir(), 'aws-sso-indicator', 'home', '.aws', 'sso', 'cache']);
    check(GLib.file_test(probeLink, GLib.FileTest.IS_SYMLINK), `token cache symlink in the probe HOME: ${probeLink}`);
    const probeCli = GLib.build_filenamev([GLib.get_user_cache_dir(), 'aws-sso-indicator', 'home', '.aws', 'cli', 'cache']);
    check(!GLib.file_test(probeCli, GLib.FileTest.IS_DIR) || Gio.File.new_for_path(probeCli).enumerate_children('standard::name', 0, null).next_file(null) === null, 'credentials cache in the probe HOME is empty after the probe');
    await shot('A1-panel.png');
    ind.menu.open(true);
    await Scripting.sleep(600);
    await shot('A2-menu.png');
    ind.menu.close();
    await Scripting.sleep(300);

    // login: success
    const p = ind._login(st['dead']);
    await Scripting.sleep(800);
    check(st['dead'].state === 'login', `state is login while logging in: ${st['dead'].state}`);
    await shot('A3-login-notification.png');
    await p;
    await settle(ind);
    check(st['dead'].state === 'ok', `after login dead → ok (${st['dead'].state})`);
    const titles = ind._source?.notifications.map(n => n.title) ?? [];
    console.log('NOTIFICATIONS: ' + JSON.stringify(titles));
    check(titles.some(t => t.includes('confirm the login')), 'notification with the authorization URL');
    check(titles.some(t => t.includes('logged in')), 'notification about successful login');
    check(ind._source?.notifications.find(n => n.title.includes('confirm'))?.actions?.length === 1, 'notification has the “Open page” button');

    // login: failure
    await ind._login(st['missing']);
    await settle(ind);
    check(st['missing'].state === 'missing', `failed login keeps missing: ${st['missing'].state}`);
    check((ind._source?.notifications ?? []).some(n => n.title.includes('login failed')), 'notification about failed login');

    // login: cancelled by a second click
    const nBefore = ind._source?.notifications.length ?? 0;
    const p2 = ind._login(st['missing']);
    await Scripting.sleep(300);
    await ind._login(st['missing']);
    await p2;
    await settle(ind);
    check(st['missing'].state === 'missing', `missing after cancel: ${st['missing'].state}`);
    check((ind._source?.notifications.length ?? 0) - nBefore <= 1, 'cancel does not add a failure notification');

    // panel label mode via GSettings
    settings.set_string('panel-label', 'never');
    await Scripting.sleep(2500);
    check(!ind._label.visible, 'panel-label=never → label hidden');
    settings.set_string('panel-label', 'problems');
    await Scripting.sleep(2500);
    check(ind._label.visible && ind._label.text.includes('·'), `panel-label=problems with problems → visible: ${ind._label.text}`);
    settings.set_string('panel-label', 'always');

    // hidden-sessions via GSettings → the extension re-reads the list
    settings.set_strv('hidden-sessions', ['reg-expired', 'net-error']);
    await Scripting.sleep(2500);
    await settle(ind);
    check(ind._sessions.length === 5 && !ind._sessions.some(s => s.name === 'reg-expired' || s.name === 'net-error'), `hidden-sessions → 2 hidden: ${dump(ind)}`);
    check(!ind._label.text.includes('reg-expired'), `label without hidden ones: ${ind._label.text}`);
    settings.set_strv('hidden-sessions', []);
    await Scripting.sleep(2500);
    await settle(ind);
    check(ind._sessions.length === 7, `hidden-sessions=[] → 7 again: ${ind._sessions.length}`);
    st = byName(ind);

    // “Preferences…” opens the preferences dialog (a separate GTK process)
    ind._prefsItem.activate(Clutter.get_current_event());
    let prefsWindow = null;
    for (let i = 0; i < 40 && !prefsWindow; i++) {
        await Scripting.sleep(250);
        prefsWindow = global.get_window_actors().map(a => a.meta_window.get_wm_class())
            .find(c => /Shell\.Extensions/i.test(c ?? ''));
    }
    check(!!prefsWindow, `preferences window appeared: ${prefsWindow}`);
    check(!ind.menu.isOpen, 'menu closed after activating Preferences…');

    // logout of all sessions via aws sso logout
    check(ind._logoutAllItem.sensitive, '“Log out of all sessions” is sensitive when tokens exist');
    const pLogout = ind._logoutAll();
    await Scripting.sleep(300);
    check(ind._sessions.every(s => s.state === 'logout'), `state is logout while logging out: ${dump(ind)}`);
    check(!ind._logoutAllItem.sensitive && !ind._loginAllItem.sensitive, 'login/logout items are insensitive while logging out');
    await pLogout;
    await settle(ind);
    check(ind._sessions.every(s => s.state === 'missing'), `all missing after logout: ${dump(ind)}`);
    check((ind._source?.notifications ?? []).some(n => n.title.includes('Logged out of all SSO sessions')), 'notification about logout');
    check(!ind._logoutAllItem.sensitive, '“Log out of all sessions” is insensitive after logout');
    const cacheLeft = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_home_dir(), '.aws', 'sso', 'cache'])).enumerate_children('standard::name', 0, null).next_file(null);
    check(cacheLeft === null, 'token cache is empty');

    // login again after logout
    await ind._login(st['dead']);
    await settle(ind);
    check(st['dead'].state === 'ok', 'login again dead → ok');

    // cache changes are picked up by the monitor: delete the dead token → missing
    const h = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, 'dead', -1);
    GLib.unlink(GLib.build_filenamev([GLib.get_home_dir(), '.aws', 'sso', 'cache', `${h}.json`]));
    await Scripting.sleep(2500);
    await settle(ind);
    check(st['dead'].state === 'missing', `cache monitor: dead → missing (${st['dead'].state})`);

    // lock screen: the extension must not be available in the unlock-dialog
    // session mode (no session-modes in metadata.json)
    Main.sessionMode.pushMode('unlock-dialog');
    await Scripting.sleep(800);
    check(!Main.panel.statusArea[UUID], 'indicator is gone in the unlock-dialog session mode');
    Main.sessionMode.popMode('unlock-dialog');
    await Scripting.sleep(800);
    check(!!Main.panel.statusArea[UUID], 'indicator is back after leaving the unlock-dialog mode');
    ind = Main.panel.statusArea[UUID];
    await settle(ind);
    st = byName(ind);

    // disable/enable without errors
    Main.extensionManager.lookup(UUID).stateObj.disable();
    check(!Main.panel.statusArea[UUID], 'no indicator after disable');
    Main.extensionManager.lookup(UUID).stateObj.enable();
    await Scripting.sleep(500);
    check(!!Main.panel.statusArea[UUID], 'indicator is back after enable');
    await settle(Main.panel.statusArea[UUID]);
}
