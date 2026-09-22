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
// or confirms that the session has to be logged in again. Probes run one at
// a time and only while the network is available — an offline refresh fails
// exactly like a dead session would.
//
// The probe runs with a separate HOME (~/.cache/aws-sso-indicator/home) where
// .aws/sso/cache is a symlink to the real token cache and .aws/cli/cache is
// empty. Otherwise the CLI would use cached role credentials (valid for up to
// 12 hours) and STS would succeed without touching the SSO token at all.
//
// Every session row opens a submenu: log in, open the console for a profile
// (temporary role credentials from `aws configure export-credentials` are
// exchanged for a federation sign-in URL, see lib/awsHttp.js), copy the
// profile name, open the access portal, log out of this session only (the
// portal Logout API plus the cache files of this session — what `aws sso
// logout` does for all of them) and check now. A session that starts needing
// a login is announced with a notification that carries a "Log in" button.
//
// Settings live in GSettings (schemas/), the preferences UI is prefs.js:
// `gnome-extensions prefs aws-sso-indicator@gvsheva` or the Extensions app.
// Scripts can use the D-Bus interface described in lib/dbus.js.

import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';

import {Extension, gettext as _, ngettext} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as LoginManager from 'resource:///org/gnome/shell/misc/loginManager.js';

import {
    SSO_CACHE_DIR, discoverSessions, findAws, getConfigPath, getCredentialsPath, isNoent,
    readTextFile, roleCredentialsCacheFiles,
} from './lib/awsConfig.js';
import {
    classifyProbeOutput, classifyToken, consoleDestination, extractUserCode, isSameLocalDay,
    lastNonEmptyLine, parseStsIdentity, signinUrl, splitDuration, tokenFromCache,
} from './lib/state.js';
import {fetchSigninToken, hooks, newHttpSession, portalLogout} from './lib/awsHttp.js';
import {DBusService} from './lib/dbus.js';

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
const PROBE_SSO_LINK = GLib.build_filenamev([PROBE_HOME, '.aws', 'sso', 'cache']);
const PROBE_CLI_CACHE = GLib.build_filenamev([PROBE_HOME, '.aws', 'cli', 'cache']);

const STS_TIMEOUT_SEC = 30;
const LOGOUT_TIMEOUT_SEC = 60;
const CREDENTIALS_TIMEOUT_SEC = 30;
const REFRESH_RETRY_SEC = 15 * 60;   // do not hit STS more often while the cache is unchanged
const OFFLINE_RETRY_SEC = 60;        // …unless the CLI could not reach AWS at all
const MONITOR_DEBOUNCE_MS = 1500;
const EXPIRY_TICK_SEC = 60;          // refresh "expires in …" details
const EXTERNAL_LOGIN_GRACE_SEC = 5;  // a token that appears this soon after our login is ours
const MAX_LABEL_NAMES = 2;           // session names in the panel label before "+N"
const CONSOLE_ISSUER = 'aws-sso-indicator';

const STATES = {
    ok: {icon: 'emblem-ok-symbolic', cls: 'aws-sso-ok'},
    expired: {icon: 'dialog-error-symbolic', cls: 'aws-sso-bad'},
    missing: {icon: 'dialog-question-symbolic', cls: 'aws-sso-bad'},
    unknown: {icon: 'dialog-warning-symbolic', cls: 'aws-sso-warn'},
    checking: {icon: 'emblem-synchronizing-symbolic', cls: 'aws-sso-busy'},
    login: {icon: 'emblem-synchronizing-symbolic', cls: 'aws-sso-busy'},
    logout: {icon: 'emblem-synchronizing-symbolic', cls: 'aws-sso-busy'},
};
const NEEDS_LOGIN = new Set(['expired', 'missing']);
const TRANSIENT = new Set(['checking', 'login', 'logout']);

function nowUnix() {
    return Math.floor(GLib.get_real_time() / 1e6);
}

function today() {
    return GLib.DateTime.new_now_local().format('%Y-%m-%d');
}

function formatExpiry(unix) {
    const format = isSameLocalDay(unix, nowUnix()) ? '%H:%M' : '%a %H:%M';
    return GLib.DateTime.new_from_unix_local(unix).format(format);
}

function tokenPath(cacheKey) {
    return GLib.build_filenamev([SSO_CACHE_DIR, `${cacheKey}.json`]);
}

// Returns null when there is no cache file and throws when it is unreadable.
// The mtime (microseconds) identifies the file's content for the throttle
// and for detecting that the file changed while a probe was running.
function readToken(cacheKey) {
    const path = tokenPath(cacheKey);
    const file = Gio.File.new_for_path(path);
    let info;
    try {
        info = file.query_info('time::modified,time::modified-usec', Gio.FileQueryInfoFlags.NONE, null);
    } catch (e) {
        if (isNoent(e))
            return null;
        throw e;
    }
    const modified = info.get_modification_date_time();
    const mtime = modified ? modified.to_unix_usec?.() ?? modified.to_unix() * 1e6 : 0;
    return tokenFromCache(JSON.parse(readTextFile(path)), mtime);
}

// The raw cache file (accessToken, region, …) or null when there is none.
function readTokenData(cacheKey) {
    try {
        return JSON.parse(readTextFile(tokenPath(cacheKey)));
    } catch (e) {
        if (e instanceof GLib.Error && isNoent(e))
            return null;
        throw e;
    }
}

function deleteFile(path) {
    try {
        Gio.File.new_for_path(path).delete(null);
        return true;
    } catch (e) {
        if (!isNoent(e))
            console.warn(`aws-sso-indicator: failed to delete ${path}: ${e.message}`);
        return false;
    }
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

// Prepares the probe HOME: the real SSO token cache through a symlink (which
// is recreated if it points anywhere else) and an empty role credentials
// cache. Returns the environment for aws.
function prepareProbeEnv(configPath, credentialsPath) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(PROBE_SSO_LINK), 0o700);
    const link = Gio.File.new_for_path(PROBE_SSO_LINK);
    let target = null;
    try {
        const info = link.query_info('standard::type,standard::symlink-target',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        target = info.get_file_type() === Gio.FileType.SYMBOLIC_LINK ? info.get_symlink_target() : '';
    } catch (e) {
        if (!isNoent(e))
            throw e;
    }
    if (target !== SSO_CACHE_DIR) {
        if (target !== null)
            link.delete(null);
        link.make_symbolic_link(SSO_CACHE_DIR, null);
    }
    clearProbeCliCache();
    return {
        HOME: PROBE_HOME,
        AWS_CONFIG_FILE: configPath,
        AWS_SHARED_CREDENTIALS_FILE: credentialsPath,
    };
}

class Session {
    constructor(def) {
        Object.assign(this, def);
        this.state = 'checking';
        this.detail = '';
        this.settledState = null;       // the last non-transient state, for notifications
        this.expiresAt = null;          // of the token behind an "ok" state
        this.identity = null;           // {account, arn, role} from the last successful probe
        this.checking = false;          // an STS probe is queued or running
        this.loggingOut = false;        // a per-session logout is running
        this.consoleBusy = false;       // credentials are being fetched for the console
        this.retryAfter = 0;            // no new probe before this time (unix) while the cache is unchanged
        this.lastRefreshMtime = null;
        this.lastVerdict = null;        // {state, detail} of the last finished probe
        this.loginProc = null;
        this.loginNotification = null;
        this.loginEndedAt = 0;
        this.onChange = null;
    }

    // Takes over a possibly changed definition from ~/.aws/config; a new
    // probe profile or region deserves a fresh probe.
    update(def) {
        if (def.probeProfile !== this.probeProfile || def.region !== this.region)
            this.retryAfter = 0;
        Object.assign(this, def);
    }

    get title() {
        const extra = this.profiles.filter(p => p !== this.name);
        return extra.length ? `${this.name} (${extra.join(', ')})` : this.name;
    }

    get busy() {
        return !!this.loginProc || this.checking || this.loggingOut;
    }

    setState(state, detail = '') {
        const previous = this.state;
        this.state = state;
        this.detail = detail;
        this.onChange?.(previous);
    }
}

// One profile of a session in the submenu: activating opens the console
// (when the profile has an account and a role), the trailing button copies
// the profile name for a terminal.
const ProfileItem = GObject.registerClass(
class ProfileItem extends PopupMenu.PopupBaseMenuItem {
    _init(session, profile, actions) {
        super._init();
        this._canOpenConsole = !!(profile.accountId && profile.roleName);
        this._label = new St.Label({
            text: profile.name,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._label);
        this.label_actor = this._label;
        if (this._canOpenConsole) {
            const detail = new St.Label({
                style_class: 'aws-sso-detail',
                text: `${profile.accountId} · ${profile.roleName}`,
                y_align: Clutter.ActorAlign.CENTER,
                opacity: 160,
            });
            detail.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            this.add_child(detail);
        }
        const copyButton = new St.Button({
            style_class: 'aws-sso-copy-button',
            child: new St.Icon({icon_name: 'edit-copy-symbolic', style_class: 'popup-menu-icon'}),
            can_focus: true,
            accessible_name: _('Copy AWS_PROFILE=%s').format(profile.name),
        });
        copyButton.connect('clicked', () => {
            actions.copyProfile(profile.name);
            this._getTopMenu()?.close(true);
        });
        this.add_child(copyButton);
        this.connect('activate', () => {
            if (this._canOpenConsole)
                actions.openConsole(session, profile);
            else
                actions.copyProfile(profile.name);
        });
        this.accessible_name = this._canOpenConsole
            ? _('Open the console as %s').format(profile.name)
            : _('Copy AWS_PROFILE=%s').format(profile.name);
    }

    update(consoleAvailable) {
        this.setSensitive(!this._canOpenConsole || consoleAvailable);
    }
});

// A session row: state icon, title, detail text and a submenu with the
// actions of the session.
const SessionItem = GObject.registerClass(
class SessionItem extends PopupMenu.PopupSubMenuMenuItem {
    _init(session, actions) {
        super._init(session.title, true);
        this._session = session;
        this._detail = new St.Label({
            style_class: 'aws-sso-detail',
            y_align: Clutter.ActorAlign.CENTER,
            opacity: 160,
        });
        this._detail.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this.insert_child_below(this._detail, this._triangleBin);

        this._identityItem = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this.menu.addMenuItem(this._identityItem);
        this._loginItem = new PopupMenu.PopupMenuItem(_('Log in'));
        this._loginItem.connect('activate', () => actions.login(session));
        this.menu.addMenuItem(this._loginItem);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._profileItems = session.profileDetails.map(profile => new ProfileItem(session, profile, actions));
        for (const item of this._profileItems)
            this.menu.addMenuItem(item);
        if (this._profileItems.length)
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._portalItem = null;
        if (session.startUrl) {
            this._portalItem = new PopupMenu.PopupMenuItem(_('Open access portal'));
            this._portalItem.connect('activate', () => actions.openPortal(session));
            this.menu.addMenuItem(this._portalItem);
        }
        this._logoutItem = new PopupMenu.PopupMenuItem(_('Log out of this session'));
        this._logoutItem.connect('activate', () => actions.logout(session));
        this.menu.addMenuItem(this._logoutItem);
        this._checkItem = new PopupMenu.PopupMenuItem(_('Check now'));
        this._checkItem.connect('activate', () => actions.checkNow(session));
        this.menu.addMenuItem(this._checkItem);
    }

    // `context` describes the indicator: {hasAws, anyLogin, loggingOut}.
    update(context) {
        const s = this._session;
        const {icon, cls} = STATES[s.state];
        this.icon.icon_name = icon;
        this.icon.style_class = `popup-menu-icon ${cls}`;
        this.label.text = s.title;
        this._detail.text = s.detail;

        const identity = s.identity ? _('as %s@%s').format(s.identity.role, s.identity.account) : '';
        this._identityItem.label.text = identity;
        this._identityItem.visible = !!identity;
        const parts = [s.detail, identity].filter(Boolean);
        this.accessible_name = parts.length ? `${s.title}: ${parts.join(', ')}` : s.title;

        const busy = s.busy || context.loggingOut;
        this._loginItem.label.text = s.loginProc ? _('Cancel login') : _('Log in');
        this._loginItem.setSensitive(context.hasAws && !context.loggingOut && !s.checking && !s.loggingOut &&
            (!!s.loginProc || !context.anyLogin));
        for (const item of this._profileItems)
            item.update(context.hasAws && s.state === 'ok' && !s.consoleBusy);
        this._logoutItem.setSensitive(!busy && !context.anyLogin && s.state !== 'missing' && s.state !== 'logout');
        this._checkItem.setSensitive(!busy && !context.loggingOut);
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
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(this._icon);
        box.add_child(this._label);
        this.add_child(box);

        this._sessions = [];
        this._items = new Map();
        this._source = null;
        this._aws = null;
        this._configPath = null;
        this._credentialsPath = null;
        this._configMonitor = null;
        this._labelMode = settings.get_string('panel-label');
        this._monochrome = settings.get_boolean('monochrome-icon');
        this._loggingOut = false;
        this._destroyed = false;
        this._reminderPending = true;     // the daily reminder is considered after the first full check
        this._timerId = 0;
        this._expiryTimerId = 0;
        this._debounceId = 0;
        this._stateChangedIdleId = 0;
        this._pendingReload = false;
        this._pendingCheck = false;
        this._pendingForce = false;
        this._monitors = [];
        this._procs = new Set();          // probe, logout and credentials processes in flight
        this._procTimeouts = new Set();   // their timeout sources
        this._probeQueue = [];
        this._probeRunning = false;
        this._http = newHttpSession();
        this._actions = {
            login: s => this._login(s).catch(logError),
            openConsole: (s, profile) => this._openConsole(s, profile).catch(logError),
            copyProfile: name => this._copyProfile(name),
            openPortal: s => this._openUri(s.startUrl),
            logout: s => this._logoutSession(s).catch(logError),
            checkNow: s => this._checkSession(s, {force: true, always: true}),
        };

        // Menu layout: session rows (each with a submenu), bulk actions,
        // then housekeeping.
        this._sessionSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._sessionSection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._loginAllItem = new PopupMenu.PopupMenuItem(_('Log in to all expired sessions'));
        this._loginAllItem.connect('activate', () => this._loginAll().catch(logError));
        this.menu.addMenuItem(this._loginAllItem);

        // `aws sso logout` ends all SSO sessions at once and clears the token
        // and role credentials caches; a single session is logged out from
        // its submenu.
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

        this._monitors.push(this._monitor(SSO_CACHE_DIR, true, () => this._schedule({check: true})));
        this._settingsIds = [
            settings.connect('changed::panel-label', () => {
                this._labelMode = settings.get_string('panel-label');
                this._render();
            }),
            settings.connect('changed::monochrome-icon', () => {
                this._monochrome = settings.get_boolean('monochrome-icon');
                this._render();
            }),
            settings.connect('changed::expiry-format', () => {
                this._syncExpiryTimer();
                this._refreshDetails();
            }),
            settings.connect('changed::check-interval-minutes', () => this._restartTimer()),
            settings.connect('changed::aws-path', () => this._schedule({reload: true})),
            settings.connect('changed::aws-config-path', () => this._schedule({reload: true})),
            settings.connect('changed::aws-credentials-path', () => this._schedule({reload: true})),
            settings.connect('changed::hidden-sessions', () => this._schedule({reload: true})),
        ];

        // Probes are pointless offline; once the network is back (or the
        // machine woke up) the sessions that could not be checked are
        // checked again.
        this._network = Gio.NetworkMonitor.get_default();
        this._networkId = this._network.connect('network-changed', (_monitor, available) => {
            if (available)
                this._schedule({check: true, force: true});
        });
        this._loginManager = LoginManager.getLoginManager();
        this._sleepId = this._loginManager.connect('prepare-for-sleep', (_manager, aboutToSuspend) => {
            if (!aboutToSuspend)
                this._schedule({check: true});
        });

        this._keybindingNames = [];
        const handlers = {
            'shortcut-open-menu': () => this.menu.toggle(),
            'shortcut-login-all': () => this._loginAll().catch(logError),
        };
        for (const [name, handler] of Object.entries(handlers)) {
            Main.wm.addKeybinding(name, settings, Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, handler);
            this._keybindingNames.push(name);
        }

        this._dbus = new DBusService(this);
        try {
            this._dbus.export();
        } catch (e) {
            console.warn(`aws-sso-indicator: D-Bus export failed: ${e.message}`);
            this._dbus = null;
        }

        this._syncExpiryTimer();
        this._reload();
    }

    destroy() {
        this._destroyed = true;
        for (const id of [this._timerId, this._expiryTimerId, this._debounceId, this._stateChangedIdleId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._timerId = this._expiryTimerId = this._debounceId = this._stateChangedIdleId = 0;
        for (const id of this._procTimeouts)
            GLib.source_remove(id);
        this._procTimeouts.clear();
        for (const monitor of this._monitors)
            monitor?.cancel();
        this._monitors = [];
        this._configMonitor?.cancel();
        this._configMonitor = null;
        for (const id of this._settingsIds)
            this._settings.disconnect(id);
        this._settingsIds = [];
        if (this._networkId)
            this._network.disconnect(this._networkId);
        if (this._sleepId)
            this._loginManager.disconnect(this._sleepId);
        this._networkId = this._sleepId = 0;
        for (const name of this._keybindingNames)
            Main.wm.removeKeybinding(name);
        this._keybindingNames = [];
        this._dbus?.unexport();
        this._dbus = null;
        // Nothing started here outlives the extension: probes, a logout, a
        // login in progress and HTTP calls are killed (the login has to be
        // repeated after the screen was locked).
        for (const proc of this._procs)
            proc.force_exit();
        this._procs.clear();
        this._probeQueue = [];
        this._http.abort();
        for (const s of this._sessions) {
            s.loginProc?.force_exit();
            s.onChange = null;
        }
        this._source?.destroy();
        this._source = null;
        super.destroy();
    }

    // --- public API (D-Bus) -------------------------------------------------

    get sessions() {
        return this._sessions;
    }

    loginByName(name) {
        this._login(this._sessionByName(name)).catch(logError);
    }

    logoutByName(name) {
        if (name)
            this._logoutSession(this._sessionByName(name)).catch(logError);
        else
            this._logoutAll().catch(logError);
    }

    refresh() {
        this._reload({force: true});
    }

    _sessionByName(name) {
        const s = this._sessions.find(o => o.name === name);
        if (!s)
            throw new Error(`no SSO session named ${name}`);
        return s;
    }

    // --- plumbing -----------------------------------------------------------

    _monitor(path, isDir, callback) {
        const file = Gio.File.new_for_path(path);
        try {
            const monitor = isDir
                ? file.monitor_directory(Gio.FileMonitorFlags.NONE, null)
                : file.monitor_file(Gio.FileMonitorFlags.NONE, null);
            monitor.connect('changed', () => callback());
            return monitor;
        } catch (e) {
            console.warn(`aws-sso-indicator: failed to monitor ${path}: ${e.message}`);
            return null;
        }
    }

    // Coalesces bursts of monitor and settings events into one action; a
    // reload requested in the meantime is never lost (it includes a check).
    _schedule({reload = false, check = false, force = false} = {}) {
        this._pendingReload ||= reload;
        this._pendingCheck ||= check;
        this._pendingForce ||= force;
        if (this._debounceId)
            GLib.source_remove(this._debounceId);
        this._debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MONITOR_DEBOUNCE_MS, () => {
            this._debounceId = 0;
            const reloadNow = this._pendingReload;
            const checkNow = this._pendingCheck;
            const forceNow = this._pendingForce;
            this._pendingReload = this._pendingCheck = this._pendingForce = false;
            if (reloadNow)
                this._reload({force: forceNow});
            else if (checkNow)
                this._checkAll({force: forceNow});
            return GLib.SOURCE_REMOVE;
        });
    }

    // Runs a process with a timeout; the process is killed in destroy().
    _runProcess(argv, timeoutSec, env = {}) {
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
                resolve({ok: false, output: e.message, timedOut: false});
                return;
            }
            this._procs.add(proc);
            let timedOut = false;
            const timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, timeoutSec, () => {
                this._procTimeouts.delete(timer);
                timedOut = true;
                proc.force_exit();
                return GLib.SOURCE_REMOVE;
            });
            this._procTimeouts.add(timer);
            proc.communicate_utf8_async(null, null).then(([output]) => {
                resolve({ok: proc.get_successful(), output: output ?? '', timedOut});
            }).catch(e => {
                resolve({ok: false, output: e.message, timedOut});
            }).finally(() => {
                this._procs.delete(proc);
                if (this._procTimeouts.delete(timer))
                    GLib.source_remove(timer);
            });
        });
    }

    _openUri(uri) {
        try {
            hooks.openUri(uri, global.create_app_launch_context(0, -1));
        } catch (e) {
            console.warn(`aws-sso-indicator: failed to open ${uri}: ${e.message}`);
        }
    }

    // --- session list -------------------------------------------------------

    // Re-reads the settings and the session list. Session objects survive
    // (state, throttle, login in progress); only their definitions change.
    _reload({force = false} = {}) {
        this._aws = findAws(this._settings.get_string('aws-path'));
        this._labelMode = this._settings.get_string('panel-label');
        if (!this._aws)
            console.warn('aws-sso-indicator: aws binary not found');
        this._syncPaths();

        let defs = [];
        try {
            defs = discoverSessions(readTextFile(this._configPath));
        } catch (e) {
            console.warn(`aws-sso-indicator: failed to read ${this._configPath}: ${e.message}`);
        }
        const hidden = new Set(this._settings.get_strv('hidden-sessions'));
        defs = defs.filter(d => !hidden.has(d.name));

        const previous = new Map(this._sessions.map(s => [s.cacheKey, s]));
        this._sessions = defs.map(def => {
            const old = previous.get(def.cacheKey);
            if (old) {
                previous.delete(def.cacheKey);
                old.update(def);
                return old;
            }
            const s = new Session(def);
            s.onChange = prev => {
                this._onSessionChanged(s, prev);
                this._render();
            };
            return s;
        });
        for (const dropped of previous.values()) {
            dropped.onChange = null;
            dropped.loginProc?.force_exit();
        }
        this._probeQueue = this._probeQueue.filter(s => this._sessions.includes(s));

        this._sessionSection.removeAll();
        this._items.clear();
        for (const s of this._sessions)
            this._items.set(s, new SessionItem(s, this._actions));
        for (const item of this._items.values())
            this._sessionSection.addMenuItem(item);
        if (!this._sessions.length) {
            const empty = new PopupMenu.PopupMenuItem(_('No SSO sessions in %s').format(this._configPath));
            empty.setSensitive(false);
            this._sessionSection.addMenuItem(empty);
        }

        this._restartTimer();
        this._render();
        this._checkAll({force});
    }

    // The config file can move (setting or AWS_CONFIG_FILE); its monitor
    // follows it.
    _syncPaths() {
        this._credentialsPath = getCredentialsPath(this._settings.get_string('aws-credentials-path'));
        const configPath = getConfigPath(this._settings.get_string('aws-config-path'));
        if (configPath === this._configPath)
            return;
        this._configPath = configPath;
        this._configMonitor?.cancel();
        this._configMonitor = this._monitor(configPath, false, () => this._schedule({reload: true}));
    }

    _restartTimer() {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        const minutes = Math.max(1, this._settings.get_int('check-interval-minutes'));
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, minutes * 60, () => {
            this._checkAll();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // "expires in …" details age by the minute; "until …" ones do not.
    _syncExpiryTimer() {
        const wanted = this._settings.get_string('expiry-format') === 'remaining';
        if (wanted && !this._expiryTimerId) {
            this._expiryTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, EXPIRY_TICK_SEC, () => {
                this._refreshDetails();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!wanted && this._expiryTimerId) {
            GLib.source_remove(this._expiryTimerId);
            this._expiryTimerId = 0;
        }
    }

    _refreshDetails() {
        for (const s of this._sessions) {
            if (s.state === 'ok' && s.expiresAt)
                s.detail = this._expiryDetail(s.expiresAt);
        }
        this._render();
    }

    // --- state checks -------------------------------------------------------

    _checkAll({force = false} = {}) {
        for (const s of this._sessions) {
            try {
                this._checkSession(s, {force});
            } catch (e) {
                console.error(`aws-sso-indicator: ${s.name}: ${e.message}`);
            }
        }
        if (!this._probeRunning)
            this._onQueueIdle();
    }

    _offline() {
        if (!this._network.network_available)
            return true;
        const connectivity = this._network.connectivity;
        return connectivity === Gio.NetworkConnectivity.LOCAL ||
            connectivity === Gio.NetworkConnectivity.PORTAL;
    }

    // Decides the state from the token cache and queues an STS probe when
    // only the CLI can tell whether the expired token is still refreshable
    // (or always, with `always`, to learn the identity behind the session).
    _checkSession(s, {force = false, always = false} = {}) {
        if (s.loginProc || s.loggingOut || this._loggingOut)
            return;

        const now = nowUnix();
        let token;
        try {
            token = readToken(s.cacheKey);
        } catch (e) {
            s.expiresAt = null;
            s.setState('unknown', _('cache: %s').format(e.message));
            return;
        }
        const verdict = classifyToken(token, now);
        if (verdict && !(always && verdict.state === 'ok')) {
            s.expiresAt = verdict.state === 'ok' ? token.expiresAt : null;
            s.setState(verdict.state, this._tokenDetail(verdict.state, token));
            return;
        }

        // The access token has expired (or the identity is wanted); the CLI
        // may be able to refresh it.
        if (s.checking)
            return;   // the probe in flight re-reads the cache when it is done
        if (!s.probeProfile || !this._aws) {
            s.expiresAt = null;
            s.setState('expired', _('login required'));
            return;
        }
        if (this._offline()) {
            s.expiresAt = null;
            s.setState('unknown', _('no network'));
            return;
        }
        const alreadyTried = s.lastRefreshMtime === token.mtime && now < s.retryAfter;
        if (alreadyTried && !force) {
            // Keep the verdict of the last probe; a login or logout that
            // ended in a transient state falls back to it as well.
            if (TRANSIENT.has(s.state))
                s.setState(s.lastVerdict?.state ?? 'expired', s.lastVerdict?.detail ?? _('login required'));
            return;
        }

        s.retryAfter = now + REFRESH_RETRY_SEC;
        s.lastRefreshMtime = token.mtime;
        s.checking = true;
        s.setState('checking', _('checking…'));
        this._probeQueue.push(s);
        this._drainProbes().catch(logError);
    }

    _tokenDetail(state, token) {
        switch (state) {
        case 'ok':
            return this._expiryDetail(token.expiresAt);
        case 'missing':
            return _('no token');
        default:
            return _('login required');
        }
    }

    _expiryDetail(expiresAt) {
        if (!expiresAt)
            return _('session alive');
        if (this._settings.get_string('expiry-format') === 'remaining')
            return _('expires in %s').format(this._formatRemaining(expiresAt - nowUnix()));
        return _('token until %s').format(formatExpiry(expiresAt));
    }

    _formatRemaining(seconds) {
        const {days, hours, minutes} = splitDuration(seconds);
        if (days)
            return _('%d d %d h').format(days, hours);
        if (hours)
            return _('%d h %02d min').format(hours, minutes);
        return _('%d min').format(minutes);
    }

    // One probe at a time: every `aws` is a Python process, and the probes
    // share the probe HOME.
    async _drainProbes() {
        if (this._probeRunning)
            return;
        this._probeRunning = true;
        try {
            while (this._probeQueue.length && !this._destroyed) {
                // eslint-disable-next-line no-await-in-loop -- sequential by design
                await this._probe(this._probeQueue.shift());
            }
        } finally {
            this._probeRunning = false;
        }
        this._onQueueIdle();
    }

    async _probe(s) {
        let result;
        try {
            const env = prepareProbeEnv(this._configPath, this._credentialsPath);
            const argv = [this._aws, 'sts', 'get-caller-identity', '--profile', s.probeProfile, '--output', 'json'];
            if (s.region)
                argv.push('--region', s.region);
            result = await this._runProcess(argv, STS_TIMEOUT_SEC, env);
        } catch (e) {
            result = {setupError: e.message};
        } finally {
            s.checking = false;
            clearProbeCliCache();
        }
        if (this._destroyed || !this._sessions.includes(s) || s.loginProc || s.loggingOut || this._loggingOut)
            return;

        if (result.setupError) {
            s.retryAfter = 0;   // not a verdict about the session: try again next time
            s.setState('unknown', _('probe failed: %s').format(result.setupError));
            console.warn(`aws-sso-indicator: ${s.name}: probe setup failed: ${result.setupError}`);
            return;
        }

        // Whatever happened meanwhile — the refresh itself, a login in a
        // terminal, a logout — is in the cache file, and a changed file wins
        // over the probe's verdict.
        let fresh;
        try {
            fresh = readToken(s.cacheKey);
        } catch (e) {
            s.setState('unknown', _('cache: %s').format(e.message));
            return;
        }
        const {result: kind, message} = classifyProbeOutput(result);
        if (kind === 'ok')
            s.identity = parseStsIdentity(result.output) ?? s.identity;
        if ((fresh?.mtime ?? null) !== s.lastRefreshMtime) {
            this._checkSession(s);
            return;
        }

        let verdict;
        switch (kind) {
        case 'ok':
            s.expiresAt = fresh?.expiresAt ?? null;
            verdict = {state: 'ok', detail: this._expiryDetail(s.expiresAt)};
            break;
        case 'expired':
            verdict = {state: 'expired', detail: _('login required')};
            break;
        case 'offline':
            s.retryAfter = nowUnix() + OFFLINE_RETRY_SEC;   // the network monitor did not notice: retry soon
            verdict = {state: 'unknown', detail: _('no network')};
            break;
        case 'timeout':
            verdict = {state: 'unknown', detail: _('timed out')};
            break;
        case 'unusable-profile':
            verdict = {state: 'unknown', detail: _('profile %s cannot be checked').format(s.probeProfile)};
            break;
        default:
            verdict = {state: 'unknown', detail: message.slice(0, 60) || _('check failed')};
        }
        if (kind !== 'ok')
            s.expiresAt = null;
        s.lastVerdict = verdict;
        s.setState(verdict.state, verdict.detail);
        if (kind !== 'ok')
            console.log(`aws-sso-indicator: ${s.name}: ${kind}: ${message}`);
    }

    // Called whenever no probe is queued or running.
    _onQueueIdle() {
        if (!this._reminderPending || this._destroyed)
            return;
        if (this._probeQueue.length || this._sessions.some(s => s.checking || TRANSIENT.has(s.state)))
            return;
        this._reminderPending = false;
        this._dailyReminder();
    }

    // --- notifications ------------------------------------------------------

    // Announces transitions between settled states: a session that starts
    // needing a login, and a login done outside the extension.
    _onSessionChanged(s, previous) {
        if (TRANSIENT.has(s.state))
            return;
        const before = s.settledState;
        s.settledState = s.state;
        if (before === null || before === s.state || this._loggingOut || s.loggingOut)
            return;
        if (NEEDS_LOGIN.has(s.state) && before === 'ok') {
            if (this._settings.get_boolean('notify-login-required'))
                this._notifyLoginRequired(s);
        } else if (s.state === 'ok' && NEEDS_LOGIN.has(before) && previous !== 'login' &&
                   nowUnix() - s.loginEndedAt > EXTERNAL_LOGIN_GRACE_SEC) {
            if (this._settings.get_boolean('notify-login-result'))
                this._notify(_('%s: logged in').format(s.name), _('A login outside the extension was detected'));
        }
    }

    _notifyLoginRequired(s) {
        const bad = this._sessions.filter(o => NEEDS_LOGIN.has(o.state));
        const actions = [{label: _('Log in'), callback: () => this._login(s).catch(logError)}];
        if (bad.length >= 2)
            actions.push({label: _('Log in to all'), callback: () => this._loginAll().catch(logError)});
        this._notify(_('%s: login required').format(s.name),
            _('The AWS SSO session has to be logged in again'), {transient: false, actions});
    }

    // Once a day (the first check after enable — i.e. after login or
    // unlock — is the moment) a summary of the sessions that need a login.
    _dailyReminder() {
        if (!this._settings.get_boolean('daily-reminder'))
            return;
        const bad = this._sessions.filter(s => NEEDS_LOGIN.has(s.state));
        if (!bad.length || this._settings.get_string('last-reminder-day') === today())
            return;
        this._settings.set_string('last-reminder-day', today());
        const many = bad.length > 1;
        this._notify(ngettext('%d session needs login', '%d sessions need login', bad.length).format(bad.length),
            bad.map(s => s.name).join(', '), {
                transient: false,
                actions: [{
                    label: many ? _('Log in to all') : _('Log in'),
                    callback: () => (many ? this._loginAll() : this._login(bad[0])).catch(logError),
                }],
            });
    }

    _notify(title, body, {transient = true, actions = []} = {}) {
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
            isTransient: transient,
        });
        for (const {label, callback} of actions) {
            notification.addAction(label, () => {
                if (!this._destroyed)
                    callback();
            });
        }
        this._source.addNotification(notification);
        return notification;
    }

    // --- actions ------------------------------------------------------------

    async _login(s) {
        if (s.loginProc) {
            s.loginProc.force_exit();   // a second click cancels
            return;
        }
        // One login at a time: each one opens the browser.
        if (this._loggingOut || s.loggingOut || this._sessions.some(o => o.loginProc))
            return;
        if (!this._aws) {
            this._notify(_('%s: aws binary not found').format(s.name),
                _('Set the path in the extension preferences'));
            return;
        }

        const mode = this._settings.get_string('login-mode');
        const argv = [this._aws, 'sso', 'login', ...s.loginArgs];
        if (mode === 'no-browser')
            argv.push('--no-browser');
        else if (mode === 'device-code')
            argv.push('--use-device-code');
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
        // browser did not open (or open the page ourselves in the
        // no-browser mode); a device code is added to the notification.
        const stream = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe()});
        const lines = [];
        let urlShown = false;
        for (;;) {
            let line;
            try {
                // eslint-disable-next-line no-await-in-loop -- the output is a stream
                line = await readLineUtf8(stream);
            } catch (e) {
                if (e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.INVALID_DATA))
                    continue;   // a line that is not UTF-8 is skipped; the stream stays usable
                // An I/O error: close our end so that the CLI cannot block
                // on a full pipe, then wait for it.
                try {
                    stream.close(null);
                } catch {
                    // already closed
                }
                break;
            }
            if (line === null)
                break;
            lines.push(line);
            const url = line.match(/https?:\/\/\S+/)?.[0];
            if (url && !urlShown && /\/authorize\?|user_code=|\/device/.test(url) && !this._destroyed) {
                urlShown = true;
                if (mode === 'no-browser')
                    this._openUri(url);
                s.loginNotification = this._notify(_('%s: confirm the login in the browser').format(s.name),
                    _('If the page did not open by itself, press the button'),
                    {transient: false, actions: [{label: _('Open page'), callback: () => this._openUri(url)}]});
                s.loginNotification.connect('destroy', () => {
                    s.loginNotification = null;
                });
            }
            const code = extractUserCode(line);
            if (code && s.loginNotification)
                s.loginNotification.body = _('Enter the code %s on the page').format(code);
        }
        try {
            await proc.wait_async(null);
        } catch (e) {
            console.warn(`aws-sso-indicator: wait ${s.name}: ${e.message}`);
        }
        s.loginProc = null;
        s.loginEndedAt = nowUnix();
        s.loginNotification?.destroy();   // the authorization URL is single-use
        if (this._destroyed)
            return;

        const tail = lines.filter(l => l.trim()).slice(-2).join('\n');
        if (this._settings.get_boolean('notify-login-result')) {
            if (proc.get_successful())
                this._notify(_('%s: logged in').format(s.name), tail);
            else if (!proc.get_if_signaled())
                this._notify(_('%s: login failed').format(s.name), tail || _('exit code %d').format(proc.get_exit_status()));
        }
        console.log(`aws-sso-indicator: login ${s.name}: ${proc.get_successful() ? 'ok' : 'failed'}`);

        this._checkSession(s);
    }

    async _logoutAll() {
        // A probe in flight could write a refreshed token back after the
        // logout deleted the cache — wait for it.
        if (this._loggingOut || !this._aws || this._sessions.some(s => s.busy))
            return;
        this._loggingOut = true;
        for (const s of this._sessions)
            s.setState('logout', _('logging out…'));

        const {ok, output} = await this._runProcess([this._aws, 'sso', 'logout'], LOGOUT_TIMEOUT_SEC);
        this._loggingOut = false;
        if (this._destroyed)
            return;

        const tail = output.trim().split('\n').filter(l => l.trim()).slice(-2).join('\n');
        if (ok && this._settings.get_boolean('notify-login-result'))
            this._notify(_('Logged out of all SSO sessions'), tail);
        else if (!ok)
            this._notify(_('Logout failed'), tail || _('aws sso logout exited with an error'));
        console.log(`aws-sso-indicator: logout: ${ok ? 'ok' : 'failed'} ${tail}`);
        this._checkAll({force: true});
    }

    // What `aws sso logout` does for every token, for one: invalidate the
    // token at the portal, then delete it and the role credentials the CLI
    // cached for the session's profiles.
    async _logoutSession(s) {
        if (this._loggingOut || s.busy || this._sessions.some(o => o.loginProc))
            return;
        s.loggingOut = true;
        s.setState('logout', _('logging out…'));

        let data = null;
        try {
            data = readTokenData(s.cacheKey);
        } catch (e) {
            console.warn(`aws-sso-indicator: ${s.name}: cannot read the token: ${e.message}`);
        }
        if (data?.accessToken) {
            try {
                await portalLogout(this._http, data.accessToken, data.region ?? s.region);
            } catch (e) {
                // Like the CLI: the local cleanup happens regardless.
                console.warn(`aws-sso-indicator: ${s.name}: portal logout: ${e.message}`);
            }
        }
        if (this._destroyed)
            return;
        for (const path of [tokenPath(s.cacheKey), ...roleCredentialsCacheFiles(s)])
            deleteFile(path);
        s.loggingOut = false;
        s.identity = null;
        if (this._settings.get_boolean('notify-login-result'))
            this._notify(_('%s: logged out').format(s.name), '');
        console.log(`aws-sso-indicator: logout ${s.name}: done`);
        this._checkSession(s);
    }

    async _loginAll() {
        // Look the sessions up again on every step: a reload may have
        // replaced the list in the meantime.
        const keys = this._sessions.filter(s => NEEDS_LOGIN.has(s.state)).map(s => s.cacheKey);
        for (const key of keys) {
            const s = this._sessions.find(o => o.cacheKey === key);
            if (!s || this._destroyed)
                break;
            if (!NEEDS_LOGIN.has(s.state) || s.loginProc)
                continue;
            // eslint-disable-next-line no-await-in-loop -- one browser flow at a time
            await this._login(s);
            if (this._destroyed || NEEDS_LOGIN.has(s.state))
                break;   // failed or cancelled — do not continue
        }
    }

    // Temporary role credentials of the profile (through the CLI, so its
    // caches and refresh logic apply) become a single-use console sign-in
    // URL. Credentials only pass through memory and the HTTPS request.
    async _openConsole(s, profile) {
        if (s.consoleBusy || !this._aws)
            return;
        s.consoleBusy = true;
        this._render();
        try {
            const argv = [this._aws, 'configure', 'export-credentials', '--profile', profile.name, '--format', 'process'];
            const {ok, output} = await this._runProcess(argv, CREDENTIALS_TIMEOUT_SEC);
            if (this._destroyed)
                return;
            if (!ok) {
                this._notify(_('%s: could not get credentials').format(profile.name), lastNonEmptyLine(output));
                return;
            }
            let creds;
            try {
                const data = JSON.parse(output.slice(output.indexOf('{')));
                creds = {accessKeyId: data.AccessKeyId, secretAccessKey: data.SecretAccessKey, sessionToken: data.SessionToken};
            } catch {
                creds = {};
            }
            if (!creds.accessKeyId || !creds.secretAccessKey || !creds.sessionToken) {
                this._notify(_('%s: could not get credentials').format(profile.name), _('unexpected output of aws configure export-credentials'));
                return;
            }
            const region = profile.region ?? s.region ?? 'us-east-1';
            const token = await fetchSigninToken(this._http, creds, region);
            if (this._destroyed)
                return;
            this._openUri(signinUrl(hooks.signinEndpoint(region), token, consoleDestination(region), CONSOLE_ISSUER));
            console.log(`aws-sso-indicator: console opened for ${profile.name}`);
        } catch (e) {
            if (!this._destroyed)
                this._notify(_('%s: could not open the console').format(profile.name), e.message);
        } finally {
            s.consoleBusy = false;
            if (!this._destroyed)
                this._render();
        }
    }

    _copyProfile(name) {
        const text = `export AWS_PROFILE=${name}`;
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
        this._notify(_('Copied to the clipboard'), text);
    }

    // --- rendering ----------------------------------------------------------

    _render() {
        if (this._destroyed)
            return;
        const context = {
            hasAws: !!this._aws,
            anyLogin: this._sessions.some(s => s.loginProc),
            loggingOut: this._loggingOut,
        };
        for (const item of this._items.values())
            item.update(context);

        const bad = this._sessions.filter(s => NEEDS_LOGIN.has(s.state));
        const busy = this._sessions.some(s => TRANSIENT.has(s.state));
        const unknown = this._sessions.some(s => s.state === 'unknown');
        const anyBusy = this._sessions.some(s => s.busy);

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
        this._icon.style_class = this._monochrome ? 'system-status-icon' : `system-status-icon ${cls}`;
        this._icon.icon_name = bad.length ? 'dialog-warning-symbolic' : 'dialog-password-symbolic';

        const names = bad.slice(0, MAX_LABEL_NAMES).map(s => s.name);
        if (bad.length > MAX_LABEL_NAMES)
            names.push(`+${bad.length - MAX_LABEL_NAMES}`);
        this._label.text = bad.length ? `AWS · ${names.join(', ')}` : 'AWS';
        this._label.visible = this._labelMode === 'always' ||
            this._labelMode === 'problems' && bad.length > 0;
        this.accessible_name = bad.length
            ? ngettext('AWS SSO: %d session needs login', 'AWS SSO: %d sessions need login', bad.length).format(bad.length)
            : _('AWS SSO: no login required');

        this._loginAllItem.setSensitive(bad.length > 0 && context.hasAws && !this._loggingOut && !context.anyLogin);
        const anyToken = this._sessions.some(s => s.state !== 'missing' && s.state !== 'logout');
        this._logoutAllItem.setSensitive(anyToken && context.hasAws && !this._loggingOut && !anyBusy);

        if (this._dbus && !this._stateChangedIdleId) {
            this._stateChangedIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._stateChangedIdleId = 0;
                this._dbus?.emitStateChanged();
                return GLib.SOURCE_REMOVE;
            });
        }
    }
});

export default class AwsSsoIndicatorExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        // The panel box and position only apply when the indicator is
        // added, so a change recreates it.
        this._settingsIds = ['panel-box', 'panel-position'].map(key =>
            this._settings.connect(`changed::${key}`, () => this._createIndicator()));
        this._createIndicator();
    }

    disable() {
        for (const id of this._settingsIds ?? [])
            this._settings.disconnect(id);
        this._settingsIds = [];
        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
    }

    _createIndicator() {
        this._indicator?.destroy();
        this._indicator = new Indicator(this, this._settings);
        Main.panel.addToStatusArea(this.uuid, this._indicator,
            this._settings.get_int('panel-position'), this._settings.get_string('panel-box'));
    }
}
