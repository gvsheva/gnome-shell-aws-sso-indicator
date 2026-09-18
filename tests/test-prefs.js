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
const switches = rows.filter(r => r instanceof Adw.SwitchRow);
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
const combo = rows.find(r => r instanceof Adw.ComboRow);
combo.selected = 2;
check(settings.get_string('panel-label') === 'never', 'combo writes panel-label');
settings.set_string('panel-label', 'problems');
check(combo.selected === 1, 'combo follows an external change');

print(failures ? `RESULT: ${failures} FAILED` : 'RESULT: ALL PASSED');
System.exit(failures ? 1 : 0);
