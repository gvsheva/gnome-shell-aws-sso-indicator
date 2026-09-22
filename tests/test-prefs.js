// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Offscreen test of prefs.js: loads it through the real ExtensionPrefsDialog
// of the org.gnome.Shell.Extensions service (like the Extensions app does)
// and exercises every row. Run it with tests/run-prefs.sh, which provides a
// Broadway display, an isolated GSettings keyfile and the fixture config.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import System from 'system';

Gio.resources_register(Gio.Resource.load('/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource'));
// What the service's main() does with pkg.initFormat().
String.prototype.format = imports.format.format;
Gtk.init();
Adw.init();

const {extensionManager} = await import('resource:///org/gnome/Shell/Extensions/js/extensionsService.js');
const {ExtensionPrefsDialog} = await import('resource:///org/gnome/Shell/Extensions/js/extensionPrefsDialog.js');

// Must be .../gnome-shell/extensions/<uuid>: that is how gettext finds the extension.
const extPath = GLib.getenv('AWS_SSO_EXT_PATH');
const meta = JSON.parse(new TextDecoder().decode(GLib.file_get_contents(`${extPath}/metadata.json`)[1]));
const v = (type, value) => new GLib.Variant(type, value);
const extension = extensionManager.createExtensionObject({
    uuid: v('s', meta.uuid),
    name: v('s', meta.name),
    description: v('s', meta.description),
    'settings-schema': v('s', meta['settings-schema']),
    'gettext-domain': v('s', meta['gettext-domain']),
    'shell-version': v('av', meta['shell-version'].map(s => v('s', s))),
    type: v('d', 2),
    state: v('d', 1),
    enabled: v('b', true),
    path: v('s', extPath),
    hasPrefs: v('b', true),
    hasUpdate: v('b', false),
    canChange: v('b', true),
    error: v('s', ''),
});

let failures = 0;
function check(cond, msg) {
    print(`${cond ? 'PASS' : 'FAIL'}: ${msg}`);
    if (!cond)
        failures++;
}

function* walk(widget) {
    yield widget;
    for (let child = widget.get_first_child(); child; child = child.get_next_sibling())
        yield* walk(child);
}

const dialog = new ExtensionPrefsDialog(extension);
dialog.present();
const loaded = await new Promise(resolve => {
    dialog.connect('loaded', () => resolve(true));
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10000, () => {
        resolve(false);
        return GLib.SOURCE_REMOVE;
    });
});
check(loaded, 'dialog reported loaded');
check(dialog.title === meta.name, `dialog title (no error page): ${dialog.title}`);
check(!!extension.stateObj, 'prefs object created');

const rows = [...walk(dialog)].filter(w => w instanceof Adw.PreferencesRow);
const groups = [...walk(dialog)].filter(w => w instanceof Adw.PreferencesGroup);
for (const row of rows)
    print(`  ${row.constructor.name}: ${row.title} | ${row.subtitle ?? ''}${row instanceof Adw.SwitchRow ? ` | active=${row.active}` : ''}`);

// Sessions: one switch per session, stale hidden names pruned, two-way sync
const settings = extension.stateObj.getSettings();
const sessionGroup = groups.find(g => g.title === 'Sessions');
const switches = [...walk(sessionGroup)].filter(w => w instanceof Adw.SwitchRow);
check(switches.length === 12, `12 session switches (${switches.length})`);
check(JSON.stringify(settings.get_strv('hidden-sessions')) === '["dead"]',
    `hidden names that are not in the config are pruned: ${settings.get_strv('hidden-sessions')}`);
const dead = switches.find(r => r.title === 'dead');
check(dead && !dead.active, 'hidden session switch is off');
check(switches.find(r => r.title === 'login-only')?.subtitle.includes('cannot be checked'), 'login-only session is flagged');
check(switches.some(r => r.title === 'quoted name'), 'quoted session name shown unquoted');
dead.active = true;
check(settings.get_strv('hidden-sessions').length === 0, 'switch on → removed from hidden-sessions');
settings.set_strv('hidden-sessions', ['mixed']);
check(!switches.find(r => r.title === 'mixed').active, 'switch follows an external settings change');

// Path to aws: applied explicitly, validated, two-way sync
const entry = rows.find(r => r instanceof Adw.EntryRow);
const checkGroup = groups.find(g => g.title === 'Checking');
entry.text = '/usr/bin';
check(settings.get_string('aws-path') === '', 'typing alone does not write aws-path');
entry.emit('apply');
check(settings.get_string('aws-path') === '/usr/bin', 'apply writes aws-path');
check(entry.has_css_class('error') && checkGroup.description.includes('not an executable file'),
    `a directory is flagged: ${checkGroup.description}`);
entry.text = '';
entry.emit('apply');
check(!entry.has_css_class('error') && /detect aws automatically/.test(checkGroup.description),
    `empty path: ${checkGroup.description}`);
settings.set_string('aws-path', '/bin/sh');
check(entry.text === '/bin/sh' && checkGroup.description === 'aws: /bin/sh',
    `entry follows an external change: ${entry.text} / ${checkGroup.description}`);

// Check interval and label mode: two-way sync
const spin = rows.find(r => r instanceof Adw.SpinRow);
spin.value = 7;
check(settings.get_int('check-interval-minutes') === 7, 'spin row writes check-interval-minutes');
settings.set_int('check-interval-minutes', 3);
check(spin.value === 3, 'spin row follows an external change');
const combo = rows.find(r => r instanceof Adw.ComboRow && r.title === 'Label next to the icon');
combo.selected = 2;
check(settings.get_string('panel-label') === 'never', 'combo writes panel-label');
settings.set_string('panel-label', 'problems');
check(combo.selected === 1, 'combo follows an external change');

// Pages
const pages = [...walk(dialog)].filter(w => w instanceof Adw.PreferencesPage && w.title);
check(pages.map(p => p.title).join('|') === 'General|Panel|Behaviour', `pages: ${pages.map(p => p.title).join(', ')}`);

// Notifications and login mode
const switchesByTitle = title => rows.find(r => r instanceof Adw.SwitchRow && r.title === title);
const loginRequired = switchesByTitle('Login required');
loginRequired.active = false;
check(settings.get_boolean('notify-login-required') === false, 'notification switch bound');
settings.set_boolean('notify-login-required', true);
check(loginRequired.active === true, 'notification switch follows an external change');
check(switchesByTitle('Daily reminder')?.active === true && switchesByTitle('Login and logout results')?.active === true, 'the other notification switches exist and are on');
const combos = rows.filter(r => r instanceof Adw.ComboRow);
const loginMode = combos.find(r => r.title === 'Authorization page');
loginMode.selected = 2;
check(settings.get_string('login-mode') === 'device-code', 'login mode combo writes login-mode');
settings.set_string('login-mode', 'browser');
check(loginMode.selected === 0, 'login mode combo follows an external change');

// Panel: area, position, monochrome, expiry format
const area = combos.find(r => r.title === 'Panel area');
area.selected = 0;
check(settings.get_string('panel-box') === 'left', 'panel area combo writes panel-box');
settings.set_string('panel-box', 'right');
const position = rows.find(r => r instanceof Adw.SpinRow && r.title === 'Position in the area');
position.value = 3;
check(settings.get_int('panel-position') === 3, 'position spin row bound');
const monochrome = switchesByTitle('Monochrome icon');
monochrome.active = true;
check(settings.get_boolean('monochrome-icon') === true, 'monochrome switch bound');
const expiry = combos.find(r => r.title === 'Token expiry');
expiry.selected = 1;
check(settings.get_string('expiry-format') === 'remaining', 'expiry format combo writes expiry-format');

// Shortcuts: validated on apply, stored in GTK notation
const shortcut = rows.find(r => r instanceof Adw.EntryRow && r.title === 'Open the menu');
shortcut.text = '<Super>x';
shortcut.emit('apply');
check(JSON.stringify(settings.get_strv('shortcut-open-menu')) === '["<Super>x"]' && !shortcut.has_css_class('error'), `valid shortcut stored: ${settings.get_strv('shortcut-open-menu')}`);
shortcut.text = 'garbage';
shortcut.emit('apply');
check(shortcut.has_css_class('error') && JSON.stringify(settings.get_strv('shortcut-open-menu')) === '["<Super>x"]', 'invalid shortcut flagged and not stored');
shortcut.text = '';
shortcut.emit('apply');
check(settings.get_strv('shortcut-open-menu').length === 0 && !shortcut.has_css_class('error'), 'empty shortcut clears the setting');
settings.set_strv('shortcut-login-all', ['<Ctrl><Alt>l']);
check(rows.find(r => r instanceof Adw.EntryRow && r.title === 'Log in to all expired sessions').text === '<Ctrl><Alt>l', 'shortcut row follows an external change');

// Files: another config file rebuilds the sessions list
const work = GLib.getenv('AWS_SSO_TEST_WORK');
const twoSessions = new TextDecoder().decode(GLib.file_get_contents(GLib.getenv('AWS_CONFIG_FILE'))[1]).split('[sso-session dead]')[0];
const altConfig = `${work}/config-two`;
GLib.file_set_contents(altConfig, twoSessions);
const configRow = rows.find(r => r instanceof Adw.EntryRow && r.title === 'AWS CLI config file');
configRow.text = altConfig;
configRow.emit('apply');
check(settings.get_string('aws-config-path') === altConfig && !configRow.has_css_class('error'), 'config path applied');
const sessionsNow = [...walk(dialog)].filter(w => w instanceof Adw.SwitchRow && groups.find(g => g.title === 'Sessions').description.includes(altConfig));
check(sessionsNow.length >= 2 && [...walk(dialog)].filter(w => w instanceof Adw.SwitchRow).filter(r => ['ok-by-file', 'refreshable', 'dead'].includes(r.title)).map(r => r.title).join() === 'ok-by-file,refreshable',
    `sessions list rebuilt from the other config: ${[...walk(dialog)].filter(w => w instanceof Adw.SwitchRow).map(r => r.title).join(', ')}`);
configRow.text = '/nonexistent/config';
configRow.emit('apply');
check(configRow.has_css_class('error'), 'a missing config file is flagged');
configRow.text = '';
configRow.emit('apply');
check(!configRow.has_css_class('error') && [...walk(dialog)].filter(w => w instanceof Adw.SwitchRow && !['Login required', 'Login and logout results', 'Daily reminder', 'Monochrome icon'].includes(w.title)).length === 12,
    'empty path restores the default config and all sessions');

print(failures ? `RESULT: ${failures} FAILED` : 'RESULT: ALL PASSED');
System.exit(failures ? 1 : 0);
