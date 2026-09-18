// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Preferences UI (GTK4/libadwaita). Runs in a separate process, so only
// GLib/Gio and the shared lib/awsConfig.js are available here.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {AWS_CONFIG_PATH, discoverSessions, findAws, readTextFile} from './lib/awsConfig.js';

const LABEL_MODES = ['always', 'problems', 'never'];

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

        const hidden = new Set(settings.get_strv('hidden-sessions'));
        for (const s of sessions) {
            const row = new Adw.SwitchRow({
                title: s.name,
                subtitle: s.profiles.length ? _('profiles: %s').format(s.profiles.join(', ')) : _('no profiles'),
                active: !hidden.has(s.name),
            });
            row.connect('notify::active', () => {
                const current = new Set(settings.get_strv('hidden-sessions'));
                if (row.active)
                    current.delete(s.name);
                else
                    current.add(s.name);
                settings.set_strv('hidden-sessions', [...current]);
            });
            group.add(row);
        }
        return group;
    }

    _buildCheckGroup(settings) {
        const detected = findAws(null);
        const group = new Adw.PreferencesGroup({
            title: _('Checking'),
            description: detected
                ? _('Leave the path empty to detect aws automatically (currently: %s).').format(detected)
                : _('Leave the path empty to detect aws automatically; aws is currently not found.'),
        });

        const interval = new Adw.SpinRow({
            title: _('Check interval'),
            subtitle: _('minutes'),
            numeric: true,
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 120,
                step_increment: 1,
                page_increment: 5,
            }),
        });
        interval.value = settings.get_int('check-interval-minutes');
        interval.connect('notify::value', () => {
            settings.set_int('check-interval-minutes', Math.round(interval.value));
        });
        group.add(interval);

        const awsPath = new Adw.EntryRow({title: _('Path to aws')});
        settings.bind('aws-path', awsPath, 'text', Gio.SettingsBindFlags.DEFAULT);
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
        const current = LABEL_MODES.indexOf(settings.get_string('panel-label'));
        label.selected = current >= 0 ? current : 0;
        label.connect('notify::selected', () => {
            settings.set_string('panel-label', LABEL_MODES[label.selected]);
        });
        group.add(label);

        return group;
    }
}
