// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// AWS SSO Indicator — shows the state of AWS SSO sessions from ~/.aws/config
// in the GNOME Shell panel.
//
// For every [sso-session] the token cache ~/.aws/sso/cache/<sha1(name)>.json
// is read. The access token lives ~1 hour, but the CLI refreshes it silently
// with the refresh token for as long as the IdC session is alive, so an
// expired expiresAt does not yet mean "login required". In that case
// `aws sts get-caller-identity` is run: it either refreshes the token quietly
// or confirms that the session has to be logged in again.
//
// The probe runs with a separate HOME (~/.cache/aws-sso-indicator/home) where
// .aws/sso/cache is a symlink to the real token cache and .aws/cli/cache is
// empty. Otherwise the CLI would use cached role credentials (valid for up to
// 12 hours) and STS would succeed without touching the SSO token at all.
//
// Settings live in GSettings (schemas/), the preferences UI is prefs.js:
// `gnome-extensions prefs aws-sso-indicator@gvsheva` or the Extensions app.

import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {
    AWS_CONFIG_PATH, AWS_CREDENTIALS_PATH, SSO_CACHE_DIR,
    discoverSessions, findAws, isNoent, readTextFile,
} from './lib/awsConfig.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');
Gio._promisify(Gio.Subprocess.prototype, 'wait_async');

// Explicit callback instead of _promisify: the shell already promisifies
// read_line_async with the default read_line_finish (bytes), but a utf8
// string is needed here.
function readLineUtf8(stream) {
    return new Promise((resolve, reject) => {
        stream.read_line_async(GLib.PRIORITY_DEFAULT, null, (s, res) => {
            try {
                resolve(s.read_line_finish_utf8(res)[0]);
            } catch (e) {
                reject(e);
            }
        });
    });
}

const PROBE_HOME = GLib.build_filenamev([GLib.get_user_cache_dir(), 'aws-sso-indicator', 'home']);
const PROBE_CLI_CACHE = GLib.build_filenamev([PROBE_HOME, '.aws', 'cli', 'cache']);

const STS_TIMEOUT_SEC = 30;
const REFRESH_RETRY_SEC = 15 * 60;   // do not hit STS more often while the cache is unchanged
const MONITOR_DEBOUNCE_MS = 1500;
const TOKEN_MARGIN_SEC = 60;

const STATES = {
    ok:       {icon: 'emblem-ok-symbolic',            cls: 'aws-sso-ok'},
    expired:  {icon: 'dialog-error-symbolic',         cls: 'aws-sso-bad'},
    missing:  {icon: 'dialog-question-symbolic',      cls: 'aws-sso-bad'},
    unknown:  {icon: 'dialog-warning-symbolic',       cls: 'aws-sso-warn'},
    checking: {icon: 'emblem-synchronizing-symbolic', cls: 'aws-sso-busy'},
    login:    {icon: 'emblem-synchronizing-symbolic', cls: 'aws-sso-busy'},
    logout:   {icon: 'emblem-synchronizing-symbolic', cls: 'aws-sso-busy'},
};
const NEEDS_LOGIN = new Set(['expired', 'missing']);

function parseIsoUnix(text) {
    if (!text)
        return null;
    return GLib.DateTime.new_from_iso8601(text, null)?.to_unix() ?? null;
}

function formatLocalTime(unix) {
    return GLib.DateTime.new_from_unix_local(unix).format('%H:%M');
}

function nowUnix() {
    return Math.floor(GLib.get_real_time() / 1e6);
}

function readToken(cacheKey) {
    const path = GLib.build_filenamev([SSO_CACHE_DIR, `${cacheKey}.json`]);
    const file = Gio.File.new_for_path(path);
    let info;
    try {
        info = file.query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
    } catch (e) {
        if (isNoent(e))
            return null;
        throw e;
    }
    const data = JSON.parse(readTextFile(path));
    return {
        expiresAt: parseIsoUnix(data.expiresAt),
        registrationExpiresAt: parseIsoUnix(data.registrationExpiresAt),
        mtime: info.get_modification_date_time()?.to_unix() ?? 0,
    };
}

// The role credentials cache in the probe HOME must be empty before a probe
// (so the CLI goes through the token provider) and after it (so no
// credentials are left behind).
function clearProbeCliCache() {
    try {
        const children = Gio.File.new_for_path(PROBE_CLI_CACHE).enumerate_children(
            'standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let info;
        while ((info = children.next_file(null)))
            children.get_child(info).delete(null);
        children.close(null);
    } catch (e) {
        if (!isNoent(e))
            console.warn(`aws-sso-indicator: failed to clear ${PROBE_CLI_CACHE}: ${e.message}`);
    }
}

// Prepares the probe HOME: the real SSO token cache through a symlink and an
// empty role credentials cache. Returns the environment for aws.
function prepareProbeEnv() {
    const ssoDir = GLib.build_filenamev([PROBE_HOME, '.aws', 'sso']);
    GLib.mkdir_with_parents(ssoDir, 0o700);
    const link = GLib.build_filenamev([ssoDir, 'cache']);
    if (!GLib.file_test(link, GLib.FileTest.IS_SYMLINK))
        Gio.File.new_for_path(link).make_symbolic_link(SSO_CACHE_DIR, null);

    clearProbeCliCache();
    return {
        HOME: PROBE_HOME,
        AWS_CONFIG_FILE: AWS_CONFIG_PATH,
        AWS_SHARED_CREDENTIALS_FILE: AWS_CREDENTIALS_PATH,
    };
}

function runProcess(argv, timeoutSec, env = {}) {
    return new Promise(resolve => {
        let proc;
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE,
            });
            for (const [k, v] of Object.entries(env))
                launcher.setenv(k, v, true);
            proc = launcher.spawnv(argv);
        } catch (e) {
            resolve({ok: false, output: e.message});
            return;
        }
        let timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeoutSec, () => {
            timer = 0;
            proc.force_exit();
            return GLib.SOURCE_REMOVE;
        });
        proc.communicate_utf8_async(null, null).then(([output]) => {
            resolve({ok: proc.get_successful(), output: output ?? ''});
        }).catch(e => {
            resolve({ok: false, output: e.message});
        }).finally(() => {
            if (timer)
                GLib.source_remove(timer);
        });
    });
}

class Session {
    constructor(def) {
        Object.assign(this, def);
        this.state = 'checking';
        this.detail = '';
        this.checking = false;      // an STS call is in flight
        this.lastRefreshAttempt = 0;
        this.lastRefreshMtime = null;
        this.loginProc = null;
        this.onChange = null;
    }

    get title() {
        const extra = this.profiles.filter(p => p !== this.name);
        return extra.length ? `${this.name} (${extra.join(', ')})` : this.name;
    }

    setState(state, detail = '') {
        this.state = state;
        this.detail = detail;
        this.onChange?.();
    }
}

const SessionItem = GObject.registerClass(
class SessionItem extends PopupMenu.PopupBaseMenuItem {
    _init(session) {
        super._init();
        this._icon = new St.Icon({style_class: 'popup-menu-icon'});
        this._title = new St.Label({
            text: session.title,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._detail = new St.Label({
            style_class: 'aws-sso-detail',
            y_align: Clutter.ActorAlign.CENTER,
            opacity: 160,
        });
        this.add_child(this._icon);
        this.add_child(this._title);
        this.add_child(this._detail);
        this.update(session);
    }

    update(session) {
        const {icon, cls} = STATES[session.state];
        this._icon.icon_name = icon;
        this._icon.style_class = `popup-menu-icon ${cls}`;
        this._detail.text = session.detail;
    }
});

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(extension, settings) {
        super._init(0.0, 'AWS SSO');
        this._extension = extension;
        this._settings = settings;

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        this._icon = new St.Icon({
            icon_name: 'dialog-password-symbolic',
            style_class: 'system-status-icon',
        });
        this._label = new St.Label({
            text: 'AWS',
            style_class: 'aws-sso-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._icon);
        box.add_child(this._label);
        this.add_child(box);

        this._sessions = [];
        this._items = new Map();
        this._source = null;
        this._loggingOut = false;
        this._timerId = 0;
        this._debounceId = 0;
        this._monitors = [];
        this._destroyed = false;

        // Menu layout: session rows (click = login), bulk actions,
        // then housekeeping.
        this._sessionSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._sessionSection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._loginAllItem = new PopupMenu.PopupMenuItem(_('Log in to all expired sessions'));
        this._loginAllItem.connect('activate', () => this._loginAll().catch(logError));
        this.menu.addMenuItem(this._loginAllItem);

        // `aws sso logout` ends all SSO sessions at once and clears the token
        // and role credentials caches — the CLI has no per-session logout.
        this._logoutAllItem = new PopupMenu.PopupMenuItem(_('Log out of all sessions'));
        this._logoutAllItem.connect('activate', () => this._logoutAll().catch(logError));
        this.menu.addMenuItem(this._logoutAllItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const refreshItem = new PopupMenu.PopupMenuItem(_('Check again'));
        refreshItem.connect('activate', () => this._reload({force: true}));
        this.menu.addMenuItem(refreshItem);

        this._prefsItem = new PopupMenu.PopupMenuItem(_('Preferences…'));
        this._prefsItem.connect('activate', () => this._extension.openPreferences());
        this.menu.addMenuItem(this._prefsItem);

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._checkAll();
        });

        this._watch(AWS_CONFIG_PATH, false, () => this._reload({force: false}));
        this._watch(SSO_CACHE_DIR, true, () => this._checkAll());
        this._settingsChangedId = settings.connect('changed',
            () => this._debounce(() => this._reload({force: false})));
        this._reload({force: false});
    }

    destroy() {
        this._destroyed = true;
        if (this._timerId)
            GLib.source_remove(this._timerId);
        if (this._debounceId)
            GLib.source_remove(this._debounceId);
        this._timerId = this._debounceId = 0;
        for (const m of this._monitors)
            m.cancel();
        this._monitors = [];
        if (this._settingsChangedId)
            this._settings.disconnect(this._settingsChangedId);
        this._settingsChangedId = 0;
        for (const s of this._sessions)
            s.onChange = null;   // a login in progress finishes on its own; we are gone
        super.destroy();
    }

    _watch(path, isDir, callback) {
        const file = Gio.File.new_for_path(path);
        try {
            const monitor = isDir
                ? file.monitor_directory(Gio.FileMonitorFlags.NONE, null)
                : file.monitor_file(Gio.FileMonitorFlags.NONE, null);
            monitor.connect('changed', () => this._debounce(callback));
            this._monitors.push(monitor);
        } catch (e) {
            console.warn(`aws-sso-indicator: failed to monitor ${path}: ${e.message}`);
        }
    }

    _debounce(callback) {
        if (this._debounceId)
            GLib.source_remove(this._debounceId);
        this._debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MONITOR_DEBOUNCE_MS, () => {
            this._debounceId = 0;
            callback();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Re-read the settings and the session list (keeping logins in progress).
    _reload({force}) {
        this._aws = findAws(this._settings.get_string('aws-path'));
        this._labelMode = this._settings.get_string('panel-label');
        if (!this._aws)
            console.warn('aws-sso-indicator: aws binary not found');

        let defs = [];
        try {
            defs = discoverSessions(readTextFile(AWS_CONFIG_PATH));
        } catch (e) {
            console.warn(`aws-sso-indicator: failed to read ${AWS_CONFIG_PATH}: ${e.message}`);
        }
        const hidden = new Set(this._settings.get_strv('hidden-sessions'));
        defs = defs.filter(d => !hidden.has(d.name));

        const previous = new Map(this._sessions.map(s => [s.cacheKey, s]));
        this._sessions = defs.map(def => {
            const old = previous.get(def.cacheKey);
            if (old?.loginProc)
                return old;
            const s = new Session(def);
            s.onChange = () => this._render();
            return s;
        });

        this._sessionSection.removeAll();
        this._items.clear();
        for (const s of this._sessions) {
            const item = new SessionItem(s);
            item.connect('activate', () => this._login(s).catch(logError));
            this._sessionSection.addMenuItem(item);
            this._items.set(s, item);
        }
        if (!this._sessions.length) {
            const empty = new PopupMenu.PopupMenuItem(_('No SSO sessions in ~/.aws/config'));
            empty.setSensitive(false);
            this._sessionSection.addMenuItem(empty);
        }

        if (this._timerId)
            GLib.source_remove(this._timerId);
        const minutes = Math.max(1, this._settings.get_int('check-interval-minutes'));
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, minutes * 60, () => {
            this._checkAll();
            return GLib.SOURCE_CONTINUE;
        });

        this._render();
        this._checkAll({force});
    }

    _checkAll({force = false} = {}) {
        for (const s of this._sessions)
            this._checkSession(s, force).catch(e => console.error(`aws-sso-indicator: ${s.name}: ${e.message}`));
    }

    async _checkSession(s, force) {
        if (s.loginProc || s.checking || this._loggingOut)
            return;

        const now = nowUnix();
        let token;
        try {
            token = readToken(s.cacheKey);
        } catch (e) {
            s.setState('unknown', _('cache: %s').format(e.message));
            return;
        }
        if (!token) {
            s.setState('missing', _('no token'));
            return;
        }
        if (token.expiresAt && token.expiresAt > now + TOKEN_MARGIN_SEC) {
            s.setState('ok', _('token until %s').format(formatLocalTime(token.expiresAt)));
            return;
        }

        // The access token has expired. The refresh token is certainly dead
        // once registrationExpiresAt has passed; otherwise let the CLI try
        // to refresh.
        if (token.registrationExpiresAt && token.registrationExpiresAt < now) {
            s.setState('expired', _('login required'));
            return;
        }
        if (!s.profiles.length || !this._aws) {
            s.setState('expired', _('login required'));
            return;
        }
        const alreadyTried = s.lastRefreshMtime === token.mtime &&
            now - s.lastRefreshAttempt < REFRESH_RETRY_SEC;
        if (alreadyTried && !force)
            return;

        s.lastRefreshAttempt = now;
        s.lastRefreshMtime = token.mtime;
        s.checking = true;
        s.setState('checking', _('checking…'));

        const argv = [this._aws, 'sts', 'get-caller-identity', '--profile', s.profiles[0], '--output', 'json'];
        if (s.region)
            argv.push('--region', s.region);
        let ok, output;
        try {
            ({ok, output} = await runProcess(argv, STS_TIMEOUT_SEC, prepareProbeEnv()));
        } catch (e) {
            ok = false;
            output = e.message;
        } finally {
            s.checking = false;
            clearProbeCliCache();
        }
        if (this._destroyed || s.loginProc)
            return;

        if (ok) {
            const fresh = readToken(s.cacheKey);
            s.setState('ok', fresh?.expiresAt ? _('token until %s').format(formatLocalTime(fresh.expiresAt)) : 'OK');
            return;
        }
        const lastLine = output.trim().split('\n').filter(l => l.trim()).pop() ?? '';
        if (/expired|refresh failed|does not exist|Error loading SSO Token|sso login|invalid_grant|UnauthorizedException/i.test(lastLine))
            s.setState('expired', _('login required'));
        else
            s.setState('unknown', lastLine.slice(0, 40) || _('check failed'));
        console.log(`aws-sso-indicator: ${s.name}: ${lastLine}`);
    }

    async _login(s) {
        if (s.loginProc) {
            s.loginProc.force_exit();   // a second click cancels
            return;
        }
        if (this._loggingOut)
            return;
        if (!this._aws) {
            this._notify(_('%s: aws binary not found').format(s.name),
                _('Set the path in the extension preferences'));
            return;
        }

        const argv = [this._aws, 'sso', 'login', ...s.loginArgs];
        let proc;
        try {
            proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
        } catch (e) {
            s.setState('unknown', e.message.slice(0, 60));
            this._notify(_('%s: failed to start aws').format(s.name), e.message);
            return;
        }
        s.loginProc = proc;
        s.setState('login', _('logging in… (click to cancel)'));

        // Read the output line by line: as soon as the CLI prints the
        // authorization URL, show a notification with a button in case the
        // browser did not open.
        const stream = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe()});
        const lines = [];
        let urlShown = false;
        for (;;) {
            let line = null;
            try {
                line = await readLineUtf8(stream);
            } catch (e) {
                break;
            }
            if (line === null)
                break;
            lines.push(line);
            const url = line.match(/https?:\/\/\S+/)?.[0];
            if (url && !urlShown && /\/authorize\?|user_code=/.test(url)) {
                urlShown = true;
                this._notify(_('%s: confirm the login in the browser').format(s.name),
                    _('If the page did not open by itself, press the button'),
                    {label: _('Open page'), uri: url});
            }
        }
        try {
            await proc.wait_async(null);
        } catch (e) {
            console.warn(`aws-sso-indicator: wait ${s.name}: ${e.message}`);
        }
        s.loginProc = null;
        if (this._destroyed)
            return;

        const tail = lines.filter(l => l.trim()).slice(-2).join('\n');
        if (proc.get_successful())
            this._notify(_('%s: logged in').format(s.name), tail);
        else if (!proc.get_if_signaled())
            this._notify(_('%s: login failed').format(s.name), tail || _('exit code %d').format(proc.get_exit_status()));
        console.log(`aws-sso-indicator: login ${s.name}: ${proc.get_successful() ? 'ok' : 'failed'}`);

        s.setState('checking', _('checking…'));
        await this._checkSession(s, true);
    }

    async _logoutAll() {
        if (this._loggingOut || !this._aws || this._sessions.some(s => s.loginProc))
            return;
        this._loggingOut = true;
        for (const s of this._sessions)
            s.setState('logout', _('logging out…'));

        const {ok, output} = await runProcess([this._aws, 'sso', 'logout'], 60);
        this._loggingOut = false;
        if (this._destroyed)
            return;

        const tail = output.trim().split('\n').filter(l => l.trim()).slice(-2).join('\n');
        if (ok)
            this._notify(_('Logged out of all SSO sessions'), tail);
        else
            this._notify(_('Logout failed'), tail || _('aws sso logout exited with an error'));
        console.log(`aws-sso-indicator: logout: ${ok ? 'ok' : 'failed'} ${tail}`);
        this._checkAll({force: true});
    }

    async _loginAll() {
        for (const s of this._sessions) {
            if (!NEEDS_LOGIN.has(s.state) || s.loginProc)
                continue;
            await this._login(s);
            if (this._destroyed || NEEDS_LOGIN.has(s.state))
                break;   // failed or cancelled — do not continue
        }
    }

    _render() {
        if (this._destroyed)
            return;
        for (const [s, item] of this._items)
            item.update(s);

        const bad = this._sessions.filter(s => NEEDS_LOGIN.has(s.state));
        const busy = this._sessions.some(s => s.state === 'checking' || s.state === 'login');
        const unknown = this._sessions.some(s => s.state === 'unknown');

        let cls;
        if (!this._sessions.length)
            cls = 'aws-sso-warn';
        else if (bad.length)
            cls = 'aws-sso-bad';
        else if (busy)
            cls = 'aws-sso-busy';
        else if (unknown)
            cls = 'aws-sso-warn';
        else
            cls = 'aws-sso-ok';
        this._icon.style_class = `system-status-icon ${cls}`;
        this._label.text = bad.length ? `AWS · ${bad.map(s => s.name).join(', ')}` : 'AWS';
        this._label.visible = this._labelMode === 'always' ||
            this._labelMode === 'problems' && bad.length > 0;
        this._loginAllItem.setSensitive(bad.length > 0 && !!this._aws && !this._loggingOut);
        const anyToken = this._sessions.some(s => s.state !== 'missing' && s.state !== 'logout');
        this._logoutAllItem.setSensitive(anyToken && !!this._aws && !this._loggingOut &&
            !this._sessions.some(s => s.loginProc));
    }

    _notify(title, body, action = null) {
        if (!this._source) {
            this._source = new MessageTray.Source({title: 'AWS SSO', iconName: 'dialog-password-symbolic'});
            this._source.connect('destroy', () => {
                this._source = null;
            });
            Main.messageTray.add(this._source);
        }
        const notification = new MessageTray.Notification({
            source: this._source,
            title,
            body,
            isTransient: !action,
        });
        if (action) {
            notification.addAction(action.label, () => {
                try {
                    Gio.AppInfo.launch_default_for_uri(action.uri, null);
                } catch (e) {
                    console.warn(`aws-sso-indicator: failed to open ${action.uri}: ${e.message}`);
                }
            });
        }
        this._source.addNotification(notification);
    }
});

export default class AwsSsoIndicatorExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._indicator = new Indicator(this, this._settings);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
    }
}
