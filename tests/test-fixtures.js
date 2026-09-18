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
const FAKE_AWS_LOG = GLib.getenv('FAKE_AWS_LOG');
const EXT_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'gnome-shell', 'extensions', UUID]);
const HOME = GLib.get_home_dir();
const CONFIG = GLib.build_filenamev([HOME, '.aws', 'config']);
const CACHE_DIR = GLib.build_filenamev([HOME, '.aws', 'sso', 'cache']);
const PROBE_HOME = GLib.build_filenamev([GLib.get_user_cache_dir(), 'aws-sso-indicator', 'home']);
const PROBE_LINK = GLib.build_filenamev([PROBE_HOME, '.aws', 'sso', 'cache']);
const PROBE_CLI = GLib.build_filenamev([PROBE_HOME, '.aws', 'cli', 'cache']);
const ALL_SESSIONS = [
    'ok-by-file', 'refreshable', 'dead', 'reg-expired', 'missing', 'net-error',
    'login-only', 'mixed', 'unusable', 'slow', 'quoted name', 'legacy-a',
];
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

const sha1 = text => GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, text, -1);
const tokenPath = name => GLib.build_filenamev([CACHE_DIR, `${sha1(name)}.json`]);
const indicator = () => Main.panel.statusArea[UUID];
const dump = ind => ind._sessions.map(s => `${s.name}=${s.state}[${s.detail}]`).join(' ');
const byName = ind => Object.fromEntries(ind._sessions.map(s => [s.name, s]));
const notifications = ind => ind._source?.notifications ?? [];

// A refreshable token like tests/lib.sh writes, expiring in `expiresInSec`.
function writeToken(name, expiresInSec) {
    const iso = sec => GLib.DateTime.new_now_utc().add_seconds(sec).format('%Y-%m-%dT%H:%M:%SZ');
    GLib.file_set_contents(tokenPath(name), JSON.stringify({
        startUrl: 'https://x.awsapps.com/start#', region: 'eu-west-1', accessToken: 't',
        expiresAt: iso(expiresInSec), clientId: 'c', clientSecret: 's', refreshToken: 'r',
        registrationExpiresAt: iso(8000000),
    }));
}

async function waitFor(cond, timeoutMs = 15000, stepMs = 100) {
    const deadline = GLib.get_monotonic_time() + timeoutMs * 1000;
    while (!cond()) {
        if (GLib.get_monotonic_time() > deadline)
            return false;
        // eslint-disable-next-line no-await-in-loop -- polling
        await Scripting.sleep(stepMs);
    }
    return true;
}

const settle = ind => waitFor(() => !ind._probeRunning &&
    !ind._sessions.some(s => s.checking || ['checking', 'login', 'logout'].includes(s.state)), 30000);

function awsLog() {
    try {
        return new TextDecoder().decode(GLib.file_get_contents(FAKE_AWS_LOG)[1]).split('\n').filter(Boolean);
    } catch {
        return [];
    }
}

// Number of STS probes so far, optionally of one profile.
function stsCalls(profile = null) {
    return awsLog().filter(l => l.includes(':: sts get-caller-identity') &&
        (!profile || l.includes(`--profile ${profile} `))).length;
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
    await waitFor(() => indicator(), 10000);
    let ind = indicator();
    check(!!ind, 'indicator is in the panel');
    await settle(ind);
    console.log(`STATES: ${dump(ind)}`);
    let st = byName(ind);
    check(ind._aws === FAKE_AWS, `aws from GSettings: ${ind._aws}`);
    check(ind._sessions.map(s => s.name).join('|') === ALL_SESSIONS.join('|'),
        `${ALL_SESSIONS.length} sessions in config order: ${ind._sessions.map(s => s.name).join(', ')}`);

    // states decided from the cache file or by the fake STS
    check(st['ok-by-file']?.state === 'ok' && stsCalls('ok-by-file') === 0, 'ok-by-file → ok without STS');
    check(st['refreshable']?.state === 'ok' && st['refreshable'].detail.startsWith('token until'),
        `refreshable → STS refreshed the token → ok (${st['refreshable']?.detail})`);
    check(st['refreshable']?.title === 'refreshable (refreshable-second)', `title includes the second profile: ${st['refreshable']?.title}`);
    check(st['dead']?.state === 'expired', 'dead → STS: refresh failed → expired');
    check(st['reg-expired']?.state === 'expired' && stsCalls('reg-expired') === 0, 'reg-expired → expired without STS');
    check(st['missing']?.state === 'missing', 'missing → missing');
    check(st['net-error']?.state === 'unknown' && st['net-error'].detail === 'no network',
        `net-error → unknown "no network" (${st['net-error']?.detail})`);
    check(st['login-only']?.state === 'expired' && stsCalls('login-only') === 0, 'a login-only profile → expired without STS');
    check(st['mixed']?.state === 'ok' && stsCalls('mixed') === 1 && stsCalls('mixed-login') === 0,
        'the probe uses the full profile, not the login-only one');
    check(st['unusable']?.state === 'unknown' && st['unusable'].detail.includes('cannot be checked'),
        `unusable profile → unknown (${st['unusable']?.detail})`);
    check(st['slow']?.state === 'ok', 'slow probe → ok');
    check(st['quoted name']?.state === 'ok', 'a quoted session name is unquoted and its token found');
    check(st['legacy-a']?.state === 'ok' && st['legacy-a']?.profiles.join() === 'legacy-a,legacy-b',
        'legacy profiles grouped by start_url → ok');

    // panel
    check(ind._label.text === 'AWS · dead, reg-expired, +2', `panel label shows two names and +N: ${ind._label.text}`);
    check(ind._icon.style_class.includes('aws-sso-bad') && ind._icon.icon_name === 'dialog-warning-symbolic',
        `panel icon: ${ind._icon.icon_name} ${ind._icon.style_class}`);
    check(ind.accessible_name === 'AWS SSO: 4 sessions need login', `accessible name: ${ind.accessible_name}`);
    const deadItem = ind._items.get(st['dead']);
    check(deadItem?.label_actor === deadItem?._title && deadItem?.accessible_name === 'dead: login required',
        `session row is accessible: ${deadItem?.accessible_name}`);
    check(ind._logoutAllItem.sensitive && ind._loginAllItem.sensitive, 'bulk actions are sensitive when idle');

    // probe isolation: STS runs in the probe HOME with the real config
    const sts = awsLog().filter(l => l.includes(':: sts '));
    check(sts.length > 0 && sts.every(l => l.includes(`HOME=${PROBE_HOME} `) && l.includes(`CFG=${CONFIG} `)),
        `probes run in the probe HOME with the real config (${sts[0]})`);
    check(GLib.file_test(PROBE_LINK, GLib.FileTest.IS_SYMLINK) && GLib.file_read_link(PROBE_LINK) === CACHE_DIR,
        `token cache symlink in the probe HOME points at ${CACHE_DIR}`);
    check(GLib.file_test(PROBE_CLI, GLib.FileTest.IS_DIR) &&
        Gio.File.new_for_path(PROBE_CLI).enumerate_children('standard::name', 0, null).next_file(null) === null,
    'credentials cache in the probe HOME exists and is empty after the probes');
    await shot('A1-panel.png');
    ind.menu.open(true);
    await Scripting.sleep(600);
    await shot('A2-menu.png');
    ind.menu.close();
    await Scripting.sleep(300);

    // login: success; the URL notification is shown while it runs and
    // withdrawn afterwards; a second login meanwhile is refused
    const stsBeforeLogin = stsCalls();
    const p = ind._login(st['dead']);
    await waitFor(() => st['dead'].state === 'login', 2000);
    check(st['dead'].state === 'login', `state is login while logging in: ${st['dead'].state}`);
    await ind._login(st['missing']);
    check(st['missing'].state === 'missing' && !st['missing'].loginProc, 'a second login while one is running is refused');
    check(!ind._loginAllItem.sensitive && !ind._logoutAllItem.sensitive, 'bulk actions are insensitive while logging in');
    await waitFor(() => notifications(ind).some(n => n.title.includes('confirm the login')), 3000);
    const confirm = notifications(ind).find(n => n.title.includes('confirm the login'));
    check(confirm?.actions?.length === 1, 'notification with the authorization URL has the “Open page” button');
    await shot('A3-login-notification.png');
    await p;
    await settle(ind);
    check(st['dead'].state === 'ok', `after login dead → ok (${st['dead'].state})`);
    check(stsCalls() === stsBeforeLogin, 'a fresh token after login needs no STS');
    check(!notifications(ind).some(n => n.title.includes('confirm the login')), 'the URL notification is withdrawn after the login');
    check(notifications(ind).some(n => n.title.includes('logged in')), 'notification about successful login');
    check(stsCalls('sso') === 0 && awsLog().filter(l => l.includes(':: sso login')).every(l => l.includes(`HOME=${HOME} `)),
        'logins run in the real HOME');

    // login: failure
    await ind._login(st['missing']);
    await settle(ind);
    check(st['missing'].state === 'missing', `failed login keeps missing: ${st['missing'].state}`);
    check(notifications(ind).some(n => n.title.includes('login failed')), 'notification about failed login');

    // login: cancelled by a second click
    const nBefore = notifications(ind).length;
    const p2 = ind._login(st['missing']);
    await Scripting.sleep(300);
    await ind._login(st['missing']);
    await p2;
    await settle(ind);
    check(st['missing'].state === 'missing', `missing after cancel: ${st['missing'].state}`);
    check(notifications(ind).length - nBefore <= 1, 'cancel does not add a failure notification');

    // a settings change neither resets the states nor triggers new probes
    const stsBeforeSettings = stsCalls();
    settings.set_string('panel-label', 'never');
    await waitFor(() => !ind._label.visible, 3000);
    check(!ind._label.visible, 'panel-label=never → label hidden');
    check(st['unusable'].state === 'unknown' && !ind._sessions.some(s => s.state === 'checking'),
        `states survive a settings change: ${dump(ind)}`);
    await Scripting.sleep(2000);
    check(stsCalls() === stsBeforeSettings, `no new STS probes after a settings change (${stsCalls()} vs ${stsBeforeSettings})`);
    settings.set_string('panel-label', 'problems');
    await waitFor(() => ind._label.visible, 3000);
    check(ind._label.visible && ind._label.text.includes('·'), `panel-label=problems with problems → visible: ${ind._label.text}`);
    settings.set_string('panel-label', 'always');
    await waitFor(() => ind._label.visible, 3000);

    // hidden-sessions → reload: the session objects, their verdicts and the
    // probe throttle survive
    const unusable = st['unusable'];
    settings.set_strv('hidden-sessions', ['reg-expired', 'net-error']);
    await waitFor(() => ind._sessions.length === ALL_SESSIONS.length - 2, 5000);
    await settle(ind);
    check(ind._sessions.length === ALL_SESSIONS.length - 2 && !ind._sessions.some(s => s.name === 'reg-expired' || s.name === 'net-error'),
        `hidden-sessions → 2 hidden: ${dump(ind)}`);
    check(ind._sessions.includes(unusable) && unusable.state === 'unknown', 'session objects and their verdicts survive a reload');
    check(stsCalls('unusable') === 1, `the probe throttle survives a reload (${stsCalls('unusable')} probes of unusable)`);
    check(!ind._label.text.includes('reg-expired'), `label without hidden ones: ${ind._label.text}`);
    settings.set_strv('hidden-sessions', []);
    await waitFor(() => ind._sessions.length === ALL_SESSIONS.length, 5000);
    await settle(ind);
    check(ind._sessions.length === ALL_SESSIONS.length, `hidden-sessions=[] → all again: ${ind._sessions.length}`);
    st = byName(ind);

    // “Check again” probes throttled sessions once more and repairs a stale probe symlink
    Gio.File.new_for_path(PROBE_LINK).delete(null);
    Gio.File.new_for_path(PROBE_LINK).make_symbolic_link('/nonexistent', null);
    ind._reload({force: true});
    await settle(ind);
    check(stsCalls('unusable') === 2, `“Check again” probes a throttled session again (${stsCalls('unusable')})`);
    check(GLib.file_read_link(PROBE_LINK) === CACHE_DIR, 'a stale probe symlink is recreated');
    check(st['unusable'].state === 'unknown' && st['dead'].state === 'ok', `states after “Check again”: ${dump(ind)}`);

    // “Preferences…” opens the preferences dialog (a separate GTK process)
    ind._prefsItem.activate(Clutter.get_current_event());
    let prefsWindow = null;
    await waitFor(() => {
        prefsWindow = global.get_window_actors().map(a => a.meta_window.get_wm_class())
            .find(c => /Shell\.Extensions/i.test(c ?? ''));
        return !!prefsWindow;
    }, 10000, 250);
    check(!!prefsWindow, `preferences window appeared: ${prefsWindow}`);
    check(!ind.menu.isOpen, 'menu closed after activating Preferences…');

    // logout is refused while a probe runs (the probe could write a
    // refreshed token back after the logout)
    writeToken('slow', -300);
    await waitFor(() => st['slow'].checking, 5000);
    check(st['slow'].checking, 'an expired token written to the cache is probed again');
    check(!ind._logoutAllItem.sensitive, '“Log out of all sessions” is insensitive during a probe');
    await ind._logoutAll();
    check(!ind._loggingOut && st['dead'].state === 'ok', 'logout is refused while a probe is running');
    await settle(ind);
    check(st['slow'].state === 'ok', `slow → refreshed again → ok (${st['slow'].state})`);

    // logout of all sessions via aws sso logout
    check(ind._logoutAllItem.sensitive, '“Log out of all sessions” is sensitive when tokens exist');
    const pLogout = ind._logoutAll();
    await Scripting.sleep(300);
    check(ind._sessions.every(s => s.state === 'logout'), `state is logout while logging out: ${dump(ind)}`);
    check(!ind._logoutAllItem.sensitive && !ind._loginAllItem.sensitive, 'login/logout items are insensitive while logging out');
    await pLogout;
    await settle(ind);
    check(ind._sessions.every(s => s.state === 'missing'), `all missing after logout: ${dump(ind)}`);
    check(notifications(ind).some(n => n.title.includes('Logged out of all SSO sessions')), 'notification about logout');
    check(!ind._logoutAllItem.sensitive, '“Log out of all sessions” is insensitive after logout');
    check(Gio.File.new_for_path(CACHE_DIR).enumerate_children('standard::name', 0, null).next_file(null) === null, 'token cache is empty');
    check(awsLog().filter(l => l.includes(':: sso logout')).every(l => l.includes(`HOME=${HOME} `)), 'logout runs in the real HOME');

    // “Log in to all expired sessions” runs logins one after another and
    // stops at the first failure
    const loginsBefore = awsLog().filter(l => l.includes(':: sso login')).length;
    await ind._loginAll();
    await settle(ind);
    const loginsAfter = awsLog().filter(l => l.includes(':: sso login')).length;
    check(st['ok-by-file'].state === 'ok' && loginsAfter > loginsBefore, `“Log in to all” logged in ${loginsAfter - loginsBefore} sessions: ${dump(ind)}`);
    check(st['missing'].state === 'missing' && st['legacy-a'].state === 'missing', 'the sequence stops at the first failed login');

    // cache changes are picked up by the monitor: delete a token → missing
    GLib.unlink(tokenPath('ok-by-file'));
    await waitFor(() => st['ok-by-file'].state === 'missing', 5000);
    check(st['ok-by-file'].state === 'missing', `cache monitor: ok-by-file → missing (${st['ok-by-file'].state})`);

    // disable while a login runs: the login is killed, the notification
    // source is removed, nothing outlives the extension
    const p3 = ind._login(st['missing']);
    await waitFor(() => st['missing'].state === 'login', 2000);
    const sourceBefore = ind._source;
    check(Main.extensionManager.disableExtension(UUID), 'disableExtension');
    check(!indicator(), 'no indicator after disable');
    check(!!sourceBefore && !(Main.messageTray.getSources?.() ?? []).includes(sourceBefore), 'notification source is gone after disable');
    await p3;
    check(!GLib.file_test(tokenPath('missing'), GLib.FileTest.EXISTS), 'the login was killed with the extension');
    check(Main.extensionManager.enableExtension(UUID), 'enableExtension');
    await waitFor(() => indicator(), 5000);
    ind = indicator();
    check(!!ind, 'indicator is back after enable');
    await settle(ind);
    st = byName(ind);
    check(st['missing']?.state === 'missing', `killed login left no token: ${st['missing']?.state}`);

    // lock screen: the extension must not be available in the unlock-dialog
    // session mode (no session-modes in metadata.json)
    Main.sessionMode.pushMode('unlock-dialog');
    await waitFor(() => !indicator(), 3000);
    check(!indicator(), 'indicator is gone in the unlock-dialog session mode');
    Main.sessionMode.popMode('unlock-dialog');
    await waitFor(() => indicator(), 3000);
    check(!!indicator(), 'indicator is back after leaving the unlock-dialog mode');
    await settle(indicator());
}
