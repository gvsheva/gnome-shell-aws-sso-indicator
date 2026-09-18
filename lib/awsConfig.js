// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Shared by extension.js and prefs.js: AWS CLI paths, ~/.aws/config parsing
// and lookup of the aws binary. GLib/Gio only — this module is also loaded in
// the GTK preferences process, where the shell modules are unavailable.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

export const AWS_DIR = GLib.build_filenamev([GLib.get_home_dir(), '.aws']);
export const AWS_CONFIG_PATH = GLib.getenv('AWS_CONFIG_FILE') ?? GLib.build_filenamev([AWS_DIR, 'config']);
export const AWS_CREDENTIALS_PATH = GLib.getenv('AWS_SHARED_CREDENTIALS_FILE') ?? GLib.build_filenamev([AWS_DIR, 'credentials']);
export const SSO_CACHE_DIR = GLib.build_filenamev([AWS_DIR, 'sso', 'cache']);

export function sha1(text) {
    return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, text, -1);
}

export function readTextFile(path) {
    const [ok, bytes] = GLib.file_get_contents(path);
    return ok ? new TextDecoder().decode(bytes) : '';
}

export function isNoent(e) {
    return e instanceof GLib.Error &&
        (e.matches(GLib.FileError, GLib.FileError.NOENT) ||
         e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND));
}

// An empty `configured` means automatic lookup.
export function findAws(configured) {
    const candidates = [
        configured || null,
        GLib.find_program_in_path('aws'),
        GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'aws']),
        '/usr/local/bin/aws',
        '/usr/bin/aws',
        '/snap/bin/aws',
    ];
    return candidates.find(p => p && GLib.file_test(p, GLib.FileTest.IS_EXECUTABLE)) ?? null;
}

// Minimal ~/.aws/config parser. A comment is only a line that starts with
// # or ;. Inside values # is not a comment (sso_start_url often ends with
// "start#").
export function parseIni(text) {
    const sections = new Map();
    let current = null;
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line || line.startsWith('#') || line.startsWith(';'))
            continue;
        const header = line.match(/^\[(.+)\]$/);
        if (header) {
            current = {};
            sections.set(header[1].trim(), current);
            continue;
        }
        const eq = line.indexOf('=');
        if (eq < 0 || !current)
            continue;
        current[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
    return sections;
}

// A session is the unit of login: an [sso-session NAME] (cache keyed by
// sha1(NAME)) or a group of legacy profiles sharing an sso_start_url (cache
// keyed by sha1(url)).
export function discoverSessions(configText) {
    const ini = parseIni(configText);
    const sessions = new Map();

    for (const [section, kv] of ini) {
        const m = section.match(/^sso-session\s+(.+)$/);
        if (!m)
            continue;
        const name = m[1];
        sessions.set(`session:${name}`, {
            name,
            region: kv.sso_region ?? null,
            profiles: [],
            cacheKey: sha1(name),
            loginArgs: ['--sso-session', name],
        });
    }

    for (const [section, kv] of ini) {
        const m = section.match(/^profile\s+(.+)$/);
        const profile = m ? m[1] : (section === 'default' ? 'default' : null);
        if (!profile)
            continue;
        if (kv.sso_session) {
            sessions.get(`session:${kv.sso_session}`)?.profiles.push(profile);
        } else if (kv.sso_start_url) {
            const key = `legacy:${kv.sso_start_url}`;
            if (!sessions.has(key)) {
                sessions.set(key, {
                    name: profile,
                    region: kv.sso_region ?? null,
                    profiles: [],
                    cacheKey: sha1(kv.sso_start_url),
                    loginArgs: ['--profile', profile],
                });
            }
            sessions.get(key).profiles.push(profile);
        }
    }

    return [...sessions.values()];
}
