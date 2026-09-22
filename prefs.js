// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Preferences UI (GTK4/libadwaita). Runs in a separate process, so only
// GLib/Gio and the shared lib/awsConfig.js are available here.

import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    discoverSessions, expandPath, findAws, getConfigPath, getCredentialsPath, readTextFile, resolveAwsPath,
} from './lib/awsConfig.js';

const LABEL_MODES = ['always', 'problems', 'never'];
const PANEL_BOXES = ['left', 'center', 'right'];
const EXPIRY_FORMATS = ['until', 'remaining'];
const LOGIN_MODES = ['browser', 'no-browser', 'device-code'];
const REFRESH_RETRY_MIN = 15;   // REFRESH_RETRY_SEC in extension.js

export default class AwsSsoIndicatorPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const general = new Adw.PreferencesPage({title: _('General'), icon_name: 'emblem-system-symbolic'});
        general.add(this._buildSessionsGroup(settings));
        general.add(this._buildCheckGroup(settings));
        general.add(this._buildPathsGroup(settings));
        window.add(general);

        const panel = new Adw.PreferencesPage({title: _('Panel'), icon_name: 'preferences-desktop-appearance-symbolic'});
        panel.add(this._buildPanelGroup(settings));
        window.add(panel);

        const behaviour = new Adw.PreferencesPage({title: _('Behaviour'), icon_name: 'input-keyboard-symbolic'});
        behaviour.add(this._buildNotificationsGroup(settings));
        behaviour.add(this._buildLoginGroup(settings));
        behaviour.add(this._buildShortcutsGroup(settings));
        window.add(behaviour);
    }

    // Disconnects a settings handler when the widget goes away.
    _follow(widget, settings, key, callback) {
        const id = settings.connect(`changed::${key}`, callback);
        widget.connect('destroy', () => settings.disconnect(id));
    }

    // A combo row for a string key with a fixed set of values.
    _comboRow(settings, key, values, titles, params) {
        const row = new Adw.ComboRow({
            ...params,
            model: Gtk.StringList.new(values.map(value => titles[value])),
        });
        const sync = () => {
            const index = values.indexOf(settings.get_string(key));
            if (index >= 0 && row.selected !== index)
                row.selected = index;
        };
        sync();
        row.connect('notify::selected', () => {
            const value = values[row.selected];
            if (settings.get_string(key) !== value)
                settings.set_string(key, value);
        });
        this._follow(row, settings, key, sync);
        return row;
    }

    _buildSessionsGroup(settings) {
        const group = new Adw.PreferencesGroup({title: _('Sessions')});
        const rows = new Map();
        const fill = () => {
            for (const row of rows.values())
                group.remove(row);
            rows.clear();
            const configPath = getConfigPath(settings.get_string('aws-config-path'));
            group.description = _('SSO sessions from %s. Disabled sessions are neither shown nor checked.').format(configPath);

            let sessions = [];
            let error = null;
            try {
                sessions = discoverSessions(readTextFile(configPath));
            } catch (e) {
                error = e.message;
            }
            if (error || !sessions.length) {
                const row = new Adw.ActionRow({
                    title: error ? _('Failed to read the AWS CLI config') : _('No SSO sessions found'),
                    subtitle: error ?? _('Add an [sso-session …] section to the AWS CLI config'),
                    sensitive: false,
                });
                group.add(row);
                rows.set('', row);
                return;
            }

            // Forget hidden names that no longer exist in the config.
            const known = new Set(sessions.map(s => s.name));
            const stored = settings.get_strv('hidden-sessions');
            const hidden = stored.filter(name => known.has(name));
            if (hidden.length !== stored.length)
                settings.set_strv('hidden-sessions', hidden);

            for (const s of sessions) {
                const subtitle = [s.profiles.length ? _('profiles: %s').format(s.profiles.join(', ')) : _('no profiles')];
                if (!s.probeProfile)
                    subtitle.push(_('cannot be checked: no profile with sso_account_id and sso_role_name'));
                const row = new Adw.SwitchRow({
                    title: s.name,
                    subtitle: subtitle.join(' · '),
                    active: !hidden.includes(s.name),
                });
                row.connect('notify::active', () => {
                    const current = new Set(settings.get_strv('hidden-sessions'));
                    if (row.active)
                        current.delete(s.name);
                    else
                        current.add(s.name);
                    const next = [...current];
                    if (next.join('\n') !== settings.get_strv('hidden-sessions').join('\n'))
                        settings.set_strv('hidden-sessions', next);
                });
                group.add(row);
                rows.set(s.name, row);
            }
        };
        fill();
        // Follow changes made elsewhere (another window, gsettings) and a
        // config file that moved.
        this._follow(group, settings, 'hidden-sessions', () => {
            const current = new Set(settings.get_strv('hidden-sessions'));
            for (const [name, row] of rows) {
                if (row instanceof Adw.SwitchRow)
                    row.active = !current.has(name);
            }
        });
        this._follow(group, settings, 'aws-config-path', fill);
        return group;
    }

    _buildCheckGroup(settings) {
        const group = new Adw.PreferencesGroup({title: _('Checking')});

        const interval = new Adw.SpinRow({
            title: _('Check interval'),
            subtitle: _('minutes between checks of the token cache; a session whose check failed is probed again after %d minutes at most').format(REFRESH_RETRY_MIN),
            numeric: true,
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 120,
                step_increment: 1,
                page_increment: 5,
            }),
        });
        settings.bind('check-interval-minutes', interval, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(interval);

        // Applied with the button or Enter, not on every keystroke.
        const awsPath = new Adw.EntryRow({
            title: _('Path to aws'),
            show_apply_button: true,
            text: settings.get_string('aws-path'),
        });
        const describe = () => {
            const configured = settings.get_string('aws-path');
            const configuredOk = !configured || !!resolveAwsPath(configured);
            const effective = findAws(configured);
            if (configuredOk)
                awsPath.remove_css_class('error');
            else
                awsPath.add_css_class('error');
            if (!configuredOk)
                group.description = _('%s is not an executable file; aws is looked up automatically instead.').format(configured);
            else if (configured)
                group.description = _('aws: %s').format(effective);
            else if (effective)
                group.description = _('Leave the path empty to detect aws automatically (currently: %s).').format(effective);
            else
                group.description = _('Leave the path empty to detect aws automatically; aws is currently not found.');
        };
        awsPath.connect('apply', () => settings.set_string('aws-path', awsPath.text.trim()));
        this._follow(group, settings, 'aws-path', () => {
            const value = settings.get_string('aws-path');
            if (awsPath.text !== value)
                awsPath.text = value;
            describe();
        });
        describe();
        group.add(awsPath);

        return group;
    }

    // A path row bound to a string key: applied explicitly, ~ and $VAR
    // expanded for the check, flagged when `validate` rejects the value.
    _pathRow(settings, key, title, validate) {
        const row = new Adw.EntryRow({title, show_apply_button: true, text: settings.get_string(key)});
        const check = () => {
            const value = settings.get_string(key);
            if (!value || validate(expandPath(value)))
                row.remove_css_class('error');
            else
                row.add_css_class('error');
        };
        row.connect('apply', () => settings.set_string(key, row.text.trim()));
        this._follow(row, settings, key, () => {
            const value = settings.get_string(key);
            if (row.text !== value)
                row.text = value;
            check();
        });
        check();
        return row;
    }

    _buildPathsGroup(settings) {
        const group = new Adw.PreferencesGroup({title: _('Files')});
        const describe = () => {
            group.description = _('Leave empty to use AWS_CONFIG_FILE / AWS_SHARED_CREDENTIALS_FILE of the shell process or the defaults. Currently: %s and %s.')
                .format(getConfigPath(settings.get_string('aws-config-path')),
                    getCredentialsPath(settings.get_string('aws-credentials-path')));
        };
        describe();
        this._follow(group, settings, 'aws-config-path', describe);
        this._follow(group, settings, 'aws-credentials-path', describe);
        group.add(this._pathRow(settings, 'aws-config-path', _('AWS CLI config file'),
            path => GLib.file_test(path, GLib.FileTest.IS_REGULAR)));
        // The credentials file is optional for SSO users.
        group.add(this._pathRow(settings, 'aws-credentials-path', _('AWS CLI credentials file'),
            path => !GLib.file_test(path, GLib.FileTest.IS_DIR)));
        return group;
    }

    _buildPanelGroup(settings) {
        const group = new Adw.PreferencesGroup({title: _('Panel')});

        group.add(this._comboRow(settings, 'panel-box', PANEL_BOXES, {
            left: _('Left'),
            center: _('Centre'),
            right: _('Right'),
        }, {title: _('Panel area')}));

        const position = new Adw.SpinRow({
            title: _('Position in the area'),
            subtitle: _('0 is the first place'),
            numeric: true,
            adjustment: new Gtk.Adjustment({lower: 0, upper: 20, step_increment: 1, page_increment: 5}),
        });
        settings.bind('panel-position', position, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(position);

        const monochrome = new Adw.SwitchRow({
            title: _('Monochrome icon'),
            subtitle: _('Do not colour the panel icon by state; the icon shape and the label still show it'),
        });
        settings.bind('monochrome-icon', monochrome, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(monochrome);

        // Translated at build time: _() needs the extension object, which
        // does not exist yet when the module is imported.
        group.add(this._comboRow(settings, 'panel-label', LABEL_MODES, {
            always: _('Always'),
            problems: _('Only when login is required'),
            never: _('Never'),
        }, {
            title: _('Label next to the icon'),
            subtitle: _('“AWS” or the list of sessions that need login'),
        }));

        group.add(this._comboRow(settings, 'expiry-format', EXPIRY_FORMATS, {
            until: _('Time of day'),
            remaining: _('Remaining time'),
        }, {
            title: _('Token expiry'),
            subtitle: _('“token until 15:47” or “expires in 42 min”'),
        }));

        return group;
    }

    _buildNotificationsGroup(settings) {
        const group = new Adw.PreferencesGroup({title: _('Notifications')});
        const rows = [
            ['notify-login-required', _('Login required'), _('When a session that was alive needs a login again; the notification has a “Log in” button')],
            ['notify-login-result', _('Login and logout results'), _('Successful and failed logins, logouts, logins done in a terminal')],
            ['daily-reminder', _('Daily reminder'), _('Once a day, after login or unlock, a summary of the sessions that need a login')],
        ];
        for (const [key, title, subtitle] of rows) {
            const row = new Adw.SwitchRow({title, subtitle});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            group.add(row);
        }
        return group;
    }

    _buildLoginGroup(settings) {
        const group = new Adw.PreferencesGroup({title: _('Login')});
        group.add(this._comboRow(settings, 'login-mode', LOGIN_MODES, {
            'browser': _('Browser via CLI'),
            'no-browser': _('Browser via extension'),
            'device-code': _('Device code'),
        }, {
            title: _('Authorization page'),
            subtitle: _('“Browser via extension” passes --no-browser and opens the page itself; “Device code” passes --use-device-code, for machines the browser cannot reach (for example over SSH)'),
        }));
        return group;
    }

    // A keyboard shortcut row: the accelerator is typed in GTK notation,
    // validated on apply and stored as a one-element list.
    _shortcutRow(settings, key, title) {
        const row = new Adw.EntryRow({title, show_apply_button: true});
        const sync = () => {
            const [accel] = settings.get_strv(key);
            const text = accel ?? '';
            if (row.text !== text)
                row.text = text;
            row.remove_css_class('error');
        };
        row.connect('apply', () => {
            const text = row.text.trim();
            if (!text) {
                settings.set_strv(key, []);
                row.remove_css_class('error');
                return;
            }
            const [ok, keyval, mods] = Gtk.accelerator_parse(text);
            if (!ok || keyval === 0) {
                row.add_css_class('error');
                return;
            }
            row.remove_css_class('error');
            settings.set_strv(key, [Gtk.accelerator_name(keyval, mods)]);
        });
        sync();
        this._follow(row, settings, key, sync);
        return row;
    }

    _buildShortcutsGroup(settings) {
        const group = new Adw.PreferencesGroup({
            title: _('Keyboard shortcuts'),
            description: _('GTK notation, for example %s or %s; leave empty to disable.')
                .format(GLib.markup_escape_text('<Super>a', -1), GLib.markup_escape_text('<Ctrl><Alt>l', -1)),
        });
        group.add(this._shortcutRow(settings, 'shortcut-open-menu', _('Open the menu')));
        group.add(this._shortcutRow(settings, 'shortcut-login-all', _('Log in to all expired sessions')));
        return group;
    }
}
