// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Preferences UI (GTK4/libadwaita). Runs in a separate process, so only
// GLib/Gio and the shared lib/awsConfig.js are available here.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {AWS_CONFIG_PATH, discoverSessions, findAws, readTextFile, resolveAwsPath} from './lib/awsConfig.js';

const LABEL_MODES = ['always', 'problems', 'never'];
const REFRESH_RETRY_MIN = 15;   // REFRESH_RETRY_SEC in extension.js

export default class AwsSsoIndicatorPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage({
            title: 'AWS SSO',
            icon_name: 'dialog-password-symbolic',
        });
        page.add(this._buildSessionsGroup(settings));
        page.add(this._buildCheckGroup(settings));
        page.add(this._buildPanelGroup(settings));
        window.add(page);
    }

    _buildSessionsGroup(settings) {
        const group = new Adw.PreferencesGroup({
            title: _('Sessions'),
            description: _('SSO sessions from %s. Disabled sessions are neither shown nor checked.').format(AWS_CONFIG_PATH),
        });

        let sessions = [];
        let error = null;
        try {
            sessions = discoverSessions(readTextFile(AWS_CONFIG_PATH));
        } catch (e) {
            error = e.message;
        }
        if (error || !sessions.length) {
            group.add(new Adw.ActionRow({
                title: error ? _('Failed to read the AWS CLI config') : _('No SSO sessions found'),
                subtitle: error ?? _('Add an [sso-session …] section to the AWS CLI config'),
                sensitive: false,
            }));
            return group;
        }

        // Forget hidden names that no longer exist in the config.
        const known = new Set(sessions.map(s => s.name));
        const stored = settings.get_strv('hidden-sessions');
        const hidden = stored.filter(name => known.has(name));
        if (hidden.length !== stored.length)
            settings.set_strv('hidden-sessions', hidden);

        const rows = new Map();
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
        // Follow changes made elsewhere (another window, gsettings).
        const changedId = settings.connect('changed::hidden-sessions', () => {
            const current = new Set(settings.get_strv('hidden-sessions'));
            for (const [name, row] of rows)
                row.active = !current.has(name);
        });
        group.connect('destroy', () => settings.disconnect(changedId));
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
        const changedId = settings.connect('changed::aws-path', () => {
            const value = settings.get_string('aws-path');
            if (awsPath.text !== value)
                awsPath.text = value;
            describe();
        });
        group.connect('destroy', () => settings.disconnect(changedId));
        describe();
        group.add(awsPath);

        return group;
    }

    _buildPanelGroup(settings) {
        const group = new Adw.PreferencesGroup({title: _('Panel')});

        // Translated at build time: _() needs the extension object, which
        // does not exist yet when the module is imported.
        const labelTitles = {
            always: _('Always'),
            problems: _('Only when login is required'),
            never: _('Never'),
        };
        const label = new Adw.ComboRow({
            title: _('Label next to the icon'),
            subtitle: _('“AWS” or the list of sessions that need login'),
            model: Gtk.StringList.new(LABEL_MODES.map(mode => labelTitles[mode])),
        });
        const sync = () => {
            const index = LABEL_MODES.indexOf(settings.get_string('panel-label'));
            if (index >= 0 && label.selected !== index)
                label.selected = index;
        };
        sync();
        label.connect('notify::selected', () => {
            const mode = LABEL_MODES[label.selected];
            if (settings.get_string('panel-label') !== mode)
                settings.set_string('panel-label', mode);
        });
        const changedId = settings.connect('changed::panel-label', sync);
        group.connect('destroy', () => settings.disconnect(changedId));
        group.add(label);

        return group;
    }
}
