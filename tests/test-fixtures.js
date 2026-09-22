// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Automation script for gnome-shell-test-tool --headless: exercises the
// extension against a fake HOME (tests/mkfixtures.sh) with a fake aws
// (tests/fake-aws.sh) and a local stand-in for the AWS endpoints (portal
// logout, console federation). Run it with tests/run.sh.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import Meta from 'gi://Meta';
import Clutter from 'gi://Clutter';
import Soup from 'gi://Soup';
import St from 'gi://St';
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
const CLI_CACHE = GLib.build_filenamev([HOME, '.aws', 'cli', 'cache']);
const PROBE_HOME = GLib.build_filenamev([GLib.get_user_cache_dir(), 'aws-sso-indicator', 'home']);
const PROBE_LINK = GLib.build_filenamev([PROBE_HOME, '.aws', 'sso', 'cache']);
const PROBE_CLI = GLib.build_filenamev([PROBE_HOME, '.aws', 'cli', 'cache']);
const DBUS_PATH = '/org/gnome/Shell/Extensions/AwsSsoIndicator';
const DBUS_IFACE = 'org.gnome.Shell.Extensions.AwsSsoIndicator';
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
const exists = path => GLib.file_test(path, GLib.FileTest.EXISTS);
const indicator = () => Main.panel.statusArea[UUID];
const dump = ind => ind._sessions.map(s => `${s.name}=${s.state}[${s.detail}]`).join(' ');
const byName = ind => Object.fromEntries(ind._sessions.map(s => [s.name, s]));
const notifications = ind => ind._source?.notifications ?? [];
const today = () => GLib.DateTime.new_now_local().format('%Y-%m-%d');

// A refreshable token like tests/lib.sh writes, expiring in `expiresInSec`.
function writeToken(name, expiresInSec) {
    const iso = sec => GLib.DateTime.new_now_utc().add_seconds(sec).format('%Y-%m-%dT%H:%M:%SZ');
    GLib.file_set_contents(tokenPath(name), JSON.stringify({
        startUrl: 'https://x.awsapps.com/start#', region: 'eu-west-1', accessToken: `token-of-${name}`,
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
    !ind._sessions.some(s => s.checking || s.loggingOut || ['checking', 'login', 'logout'].includes(s.state)), 30000);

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

function clipboardText() {
    return new Promise(resolve => St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_c, text) => resolve(text)));
}

function dbusCall(method, args = null) {
    return Gio.DBus.session.call('org.gnome.Shell', DBUS_PATH, DBUS_IFACE, method, args, null,
        Gio.DBusCallFlags.NONE, -1, null);
}

// A local stand-in for the SSO portal and the console federation endpoint.
const aws = {logouts: [], federations: [], opened: [], port: 0, server: null};

function startAwsStub() {
    const server = new Soup.Server();
    server.add_handler('/logout', (_server, msg) => {
        const token = msg.get_request_headers().get_one('x-amz-sso_bearer_token');
        aws.logouts.push(token);
        msg.set_status(token === 'bad' ? 401 : 200, null);
    });
    server.add_handler('/federation', (_server, msg) => {
        const body = new TextDecoder().decode(msg.get_request_body().flatten().get_data());
        aws.federations.push(Soup.form_decode(body));
        msg.set_status(200, null);
        msg.set_response('application/json', Soup.MemoryUse.COPY,
            new TextEncoder().encode(JSON.stringify({SigninToken: 'signin-token-123'})));
    });
    server.listen_local(0, Soup.ServerListenOptions.IPV4_ONLY);
    aws.port = server.get_uris()[0].get_port();
    aws.server = server;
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

    // The AWS stand-in and the browser hook: the extension's own module
    // instance is patched, so every call goes to the local server.
    startAwsStub();
    const http = await import(`file://${EXT_DIR}/lib/awsHttp.js`);
    const config = await import(`file://${EXT_DIR}/lib/awsConfig.js`);
    http.hooks.portalEndpoint = () => `http://127.0.0.1:${aws.port}`;
    http.hooks.signinEndpoint = () => `http://127.0.0.1:${aws.port}/federation`;
    http.hooks.openUri = uri => aws.opened.push(uri);

    // states decided from the cache file or by the fake STS
    check(st['ok-by-file']?.state === 'ok' && stsCalls('ok-by-file') === 0, 'ok-by-file → ok without STS');
    check(st['refreshable']?.state === 'ok' && st['refreshable'].detail.startsWith('token until'),
        `refreshable → STS refreshed the token → ok (${st['refreshable']?.detail})`);
    check(st['refreshable']?.title === 'refreshable (refreshable-second)', `title includes the second profile: ${st['refreshable']?.title}`);
    check(st['refreshable']?.identity?.account === '2' && st['refreshable']?.identity?.role === 'R',
        `identity from the probe: ${JSON.stringify(st['refreshable']?.identity)}`);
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
    check(ind._logoutAllItem.sensitive && ind._loginAllItem.sensitive, 'bulk actions are sensitive when idle');

    // the session row: submenu with the actions, accessible name
    const refreshableItem = ind._items.get(st['refreshable']);
    const labels = refreshableItem.menu._getMenuItems().map(i => i.label_actor?.text ?? i.label?.text).filter(Boolean);
    check(labels.join('|') === 'as R@2|Log in|refreshable|refreshable-second|Open access portal|Log out of this session|Check now',
        `submenu of refreshable: ${labels.join(' | ')}`);
    check(refreshableItem.accessible_name === `refreshable (refreshable-second): ${st['refreshable'].detail}, as R@2`,
        `session row is accessible: ${refreshableItem.accessible_name}`);
    const deadItem = ind._items.get(st['dead']);
    check(deadItem.accessible_name === 'dead: login required' && deadItem.label_actor === deadItem.label,
        `expired row is accessible: ${deadItem.accessible_name}`);
    const profileItems = refreshableItem.menu._getMenuItems().filter(i => i.constructor.name === 'ProfileItem');
    check(profileItems.length === 2 && profileItems.every(i => i.sensitive), 'console items of a live session are sensitive');
    check(!deadItem.menu._getMenuItems().filter(i => i.constructor.name === 'ProfileItem').every(i => i.sensitive),
        'console items of an expired session are insensitive');

    // daily reminder: one summary with a "Log in to all" button, recorded for today
    const reminders = notifications(ind).filter(n => /sessions need login/.test(n.title));
    check(reminders.length === 1 && reminders[0].title === '4 sessions need login' && reminders[0].actions?.[0]?.label === 'Log in to all',
        `daily reminder: ${reminders.map(n => n.title).join(' | ')}`);
    check(settings.get_string('last-reminder-day') === today(), `reminder day recorded: ${settings.get_string('last-reminder-day')}`);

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

    // D-Bus: the session list
    const sessionsVariant = await dbusCall('GetSessions');
    const dbusSessions = sessionsVariant.deepUnpack()[0];
    check(dbusSessions.length === ALL_SESSIONS.length && dbusSessions.find(([name]) => name === 'dead')?.[1] === 'expired',
        `D-Bus GetSessions: ${dbusSessions.length} sessions, dead=${dbusSessions.find(([name]) => name === 'dead')?.[1]}`);

    // open the console for a profile: credentials → federation → browser
    await ind._openConsole(st['mixed'], st['mixed'].profileDetails.find(p => p.name === 'mixed'));
    const credCalls = awsLog().filter(l => l.includes(':: configure export-credentials'));
    check(credCalls.length === 1 && credCalls[0].includes('--profile mixed ') && credCalls[0].includes(`HOME=${HOME} `),
        `export-credentials for the profile in the real HOME (${credCalls[0]})`);
    const federation = aws.federations[0];
    check(federation?.Action === 'getSigninToken' && JSON.parse(federation?.Session ?? '{}').sessionId === 'AKIAFAKEmixed' &&
        federation?.SessionDuration === undefined, `federation request: ${JSON.stringify(federation)}`);
    const consoleUrl = aws.opened[0] ?? '';
    check(consoleUrl.startsWith(`http://127.0.0.1:${aws.port}/federation?Action=login&Issuer=aws-sso-indicator&Destination=https%3A%2F%2Feu-west-1.console.aws.amazon.com`) &&
        consoleUrl.endsWith('&SigninToken=signin-token-123'), `console URL opened: ${consoleUrl}`);
    await ind._openConsole(st['dead'], st['dead'].profileDetails[0]);
    check(aws.opened.length === 1 && notifications(ind).some(n => n.title === 'dead: could not get credentials'),
        'console for an expired session fails with a notification');

    // access portal and profile name
    ind._actions.openPortal(st['mixed']);
    check(aws.opened[1] === 'https://x.awsapps.com/start#', `access portal opened: ${aws.opened[1]}`);
    ind._copyProfile('refreshable-second');
    check(await clipboardText() === 'export AWS_PROFILE=refreshable-second', 'profile name copied to the clipboard');

    // log out of one session: portal Logout with the token, its files gone, others untouched
    GLib.mkdir_with_parents(CLI_CACHE, 0o700);
    const credFiles = config.roleCredentialsCacheFiles(st['refreshable']);
    for (const file of credFiles)
        GLib.file_set_contents(file, '{"ProviderType":"sso","Credentials":{}}');
    const foreign = GLib.build_filenamev([CLI_CACHE, 'deadbeef.json']);
    GLib.file_set_contents(foreign, '{"ProviderType":"sso","Credentials":{}}');
    check(credFiles.length === 2, 'two credential cache files for refreshable\'s profiles');
    await ind._logoutSession(st['refreshable']);
    await settle(ind);
    check(aws.logouts.length === 1 && aws.logouts[0] === 't', `portal logout with the token from the cache: ${aws.logouts}`);
    check(!exists(tokenPath('refreshable')) && credFiles.every(f => !exists(f)), 'token and role credentials of the session deleted');
    check(exists(foreign) && exists(tokenPath('ok-by-file')) && st['ok-by-file'].state === 'ok', 'other files and sessions untouched');
    check(st['refreshable'].state === 'missing' && !st['refreshable'].identity, `refreshable → missing after its logout (${st['refreshable'].state})`);
    check(notifications(ind).some(n => n.title === 'refreshable: logged out'), 'notification about the session logout');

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
    check(notifications(ind).some(n => n.title === 'dead: logged in'), 'notification about successful login');
    check(awsLog().filter(l => l.includes(':: sso login')).every(l => l.includes(`HOME=${HOME} `)), 'logins run in the real HOME');

    // a session that was alive and needs a login again is announced with buttons
    const requiredBefore = notifications(ind).filter(n => n.title === 'dead: login required').length;
    writeToken('dead', -300);
    await waitFor(() => st['dead'].state === 'expired', 8000);
    await settle(ind);
    const required = notifications(ind).filter(n => n.title === 'dead: login required');
    check(st['dead'].state === 'expired' && required.length === requiredBefore + 1,
        `ok → expired is announced once (${required.length})`);
    check(required.at(-1)?.actions?.map(a => a.label).join('|') === 'Log in|Log in to all',
        `the notification offers Log in and Log in to all: ${required.at(-1)?.actions?.map(a => a.label)}`);

    // login modes: the flags reach the CLI, no-browser opens the page itself
    settings.set_string('login-mode', 'no-browser');
    const openedBefore = aws.opened.length;
    await ind._login(st['missing']);
    await settle(ind);
    check(awsLog().filter(l => l.includes(':: sso login')).at(-1)?.includes('--no-browser') &&
        aws.opened[openedBefore]?.includes('/authorize?'), `no-browser mode: flag passed, page opened by the extension (${aws.opened[openedBefore]})`);
    settings.set_string('login-mode', 'device-code');
    await ind._login(st['missing']);
    await settle(ind);
    check(awsLog().filter(l => l.includes(':: sso login')).at(-1)?.includes('--use-device-code'), 'device-code mode: flag passed');
    settings.set_string('login-mode', 'browser');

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

    // expiry format and monochrome icon apply immediately
    settings.set_string('expiry-format', 'remaining');
    check(/^expires in \d+ min$/.test(st['ok-by-file'].detail), `remaining time: ${st['ok-by-file'].detail}`);
    settings.set_string('expiry-format', 'until');
    check(/^token until /.test(st['ok-by-file'].detail), `time again: ${st['ok-by-file'].detail}`);
    settings.set_boolean('monochrome-icon', true);
    check(ind._icon.style_class === 'system-status-icon', `monochrome icon: ${ind._icon.style_class}`);
    settings.set_boolean('monochrome-icon', false);
    check(ind._icon.style_class.includes('aws-sso-'), 'coloured icon again');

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
    check(st['unusable'].state === 'unknown' && st['ok-by-file'].state === 'ok', `states after “Check again”: ${dump(ind)}`);

    // “Check now” probes a live session for its identity
    const probesBefore = stsCalls('ok-by-file');
    ind._actions.checkNow(st['ok-by-file']);
    await settle(ind);
    check(stsCalls('ok-by-file') === probesBefore + 1 && st['ok-by-file'].state === 'ok' && st['ok-by-file'].detail.startsWith('token until') &&
        st['ok-by-file'].identity?.account === '1',
    `“Check now” probes a live session, keeps its expiry and learns the identity (${st['ok-by-file'].detail}, ${JSON.stringify(st['ok-by-file'].identity)})`);

    // another config file through the setting
    const twoSessions = new TextDecoder().decode(GLib.file_get_contents(CONFIG)[1]).split('[sso-session dead]')[0];
    const altConfig = GLib.build_filenamev([HOME, '.aws', 'config-two']);
    GLib.file_set_contents(altConfig, twoSessions);
    settings.set_string('aws-config-path', altConfig);
    await waitFor(() => ind._sessions.length === 2, 5000);
    await settle(ind);
    check(ind._sessions.map(s => s.name).join() === 'ok-by-file,refreshable' && ind._configPath === altConfig,
        `aws-config-path → sessions from the other file: ${ind._sessions.map(s => s.name).join()}`);
    settings.set_string('aws-config-path', '');
    await waitFor(() => ind._sessions.length === ALL_SESSIONS.length, 5000);
    await settle(ind);
    st = byName(ind);

    // keyboard shortcuts are registered and follow the setting
    settings.set_strv('shortcut-open-menu', ['<Super>F9']);
    await Scripting.sleep(300);
    check(ind._keybindingNames.length === 2, `keybindings registered: ${ind._keybindingNames.join(', ')}`);
    settings.set_strv('shortcut-open-menu', []);

    // the panel area setting recreates the indicator in the other box
    const before = ind;
    settings.set_string('panel-box', 'left');
    await waitFor(() => indicator() && indicator() !== before, 5000);
    check(indicator() !== before && Main.panel._leftBox.contains(indicator().container), 'panel-box=left moves the indicator');
    settings.set_string('panel-box', 'right');
    await waitFor(() => indicator() && Main.panel._rightBox.contains(indicator().container), 5000);
    ind = indicator();
    await settle(ind);
    st = byName(ind);
    check(Main.panel._rightBox.contains(ind.container) && ind._sessions.length === ALL_SESSIONS.length,
        `indicator back in the right box with ${ind._sessions.length} sessions`);
    check(notifications(ind).filter(n => /sessions need login/.test(n.title)).length === 0, 'no second daily reminder on the same day');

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
    check(!ind._loggingOut && st['ok-by-file'].state === 'ok', 'logout is refused while a probe is running');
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

    // cache changes are picked up by the monitor: delete a token → missing;
    // a token written by a terminal login is announced
    GLib.unlink(tokenPath('ok-by-file'));
    await waitFor(() => st['ok-by-file'].state === 'missing', 5000);
    check(st['ok-by-file'].state === 'missing', `cache monitor: ok-by-file → missing (${st['ok-by-file'].state})`);
    await Scripting.sleep(5500);   // past the grace period after our own login
    writeToken('ok-by-file', 3600);
    await waitFor(() => st['ok-by-file'].state === 'ok', 5000);
    check(st['ok-by-file'].state === 'ok' && notifications(ind).some(n => n.title === 'ok-by-file: logged in' && /outside/.test(n.body)),
        'a login done outside the extension is announced');

    // D-Bus: login, cancel, refresh, unknown session
    await dbusCall('Login', new GLib.Variant('(s)', ['reg-expired']));
    await waitFor(() => st['reg-expired'].loginProc, 2000);
    check(!!st['reg-expired'].loginProc, 'D-Bus Login starts a login');
    await dbusCall('Login', new GLib.Variant('(s)', ['reg-expired']));
    await settle(ind);
    check(!st['reg-expired'].loginProc, 'D-Bus Login again cancels it');
    let dbusError = null;
    try {
        await dbusCall('Logout', new GLib.Variant('(s)', ['no-such-session']));
    } catch (e) {
        dbusError = e.message;
    }
    check(!!dbusError && dbusError.includes('no-such-session'), `D-Bus Logout of an unknown session fails: ${dbusError}`);
    await dbusCall('Refresh');
    await settle(ind);
    check(true, 'D-Bus Refresh completes');

    // disable while a login runs: the login is killed, the notification
    // source is removed, nothing outlives the extension
    const p3 = ind._login(st['missing']);
    await waitFor(() => st['missing'].state === 'login', 2000);
    const sourceBefore = ind._source;
    check(Main.extensionManager.disableExtension(UUID), 'disableExtension');
    check(!indicator(), 'no indicator after disable');
    check(!!sourceBefore && !(Main.messageTray.getSources?.() ?? []).includes(sourceBefore), 'notification source is gone after disable');
    await p3;
    check(!exists(tokenPath('missing')), 'the login was killed with the extension');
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

    // A screenshot for the README: a short list (the screen is 720 px
    // high) with the submenu of a session open.
    settings.set_strv('hidden-sessions', ['net-error', 'login-only', 'mixed', 'unusable', 'slow', 'quoted name', 'legacy-a']);
    await waitFor(() => indicator()._sessions.length === 5, 5000);
    await settle(indicator());
    ind = indicator();
    st = byName(ind);
    ind.menu.open(false);
    await Scripting.sleep(400);
    ind._items.get(st['ok-by-file'] ?? st['refreshable']).setSubmenuShown(true);
    await Scripting.sleep(1200);
    await shot('A4-submenu.png');
    ind.menu.close();
    settings.set_strv('hidden-sessions', []);
    await waitFor(() => indicator()._sessions.length === ALL_SESSIONS.length, 5000);
    await settle(indicator());
    aws.server.disconnect();
}
