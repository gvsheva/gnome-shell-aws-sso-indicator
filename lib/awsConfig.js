// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Shared by extension.js and prefs.js: AWS CLI paths, ~/.aws/config parsing
// and lookup of the aws binary. GLib/Gio only — this module is also loaded in
// the GTK preferences process, where the shell modules are unavailable.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

// Expands a leading ~ and $VAR / ${VAR} like botocore does for
// AWS_CONFIG_FILE (os.path.expandvars(os.path.expanduser(path))); unknown
// variables are left as they are.
export function expandPath(path) {
    return path
        .replace(/^~(?=\/|$)/, GLib.get_home_dir())
        .replace(/\$\{([^}]+)\}|\$(\w+)/g, (m, braced, plain) => GLib.getenv(braced ?? plain) ?? m);
}

function envPath(name) {
    const value = GLib.getenv(name);
    return value ? expandPath(value) : null;
}

export const AWS_DIR = GLib.build_filenamev([GLib.get_home_dir(), '.aws']);
export const AWS_CONFIG_PATH = envPath('AWS_CONFIG_FILE') ?? GLib.build_filenamev([AWS_DIR, 'config']);
export const AWS_CREDENTIALS_PATH = envPath('AWS_SHARED_CREDENTIALS_FILE') ?? GLib.build_filenamev([AWS_DIR, 'credentials']);
// botocore hard-codes both caches relative to HOME.
export const SSO_CACHE_DIR = GLib.build_filenamev([AWS_DIR, 'sso', 'cache']);
export const CLI_CACHE_DIR = GLib.build_filenamev([AWS_DIR, 'cli', 'cache']);

// The config and credentials files: an explicit setting wins over the
// environment of the shell process, which wins over the defaults.
export function getConfigPath(configured) {
    return configured?.trim() ? expandPath(configured.trim()) : AWS_CONFIG_PATH;
}

export function getCredentialsPath(configured) {
    return configured?.trim() ? expandPath(configured.trim()) : AWS_CREDENTIALS_PATH;
}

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

// Returns the expanded path when it names an executable regular file
// (directories pass GLib.FileTest.IS_EXECUTABLE alone), otherwise null.
export function resolveAwsPath(path) {
    if (!path || !path.trim())
        return null;
    const expanded = expandPath(path.trim());
    const ok = GLib.file_test(expanded, GLib.FileTest.IS_REGULAR) &&
        GLib.file_test(expanded, GLib.FileTest.IS_EXECUTABLE);
    return ok ? expanded : null;
}

// An empty `configured` means automatic lookup; an unusable configured path
// falls back to it as well (prefs.js flags such a path to the user).
export function findAws(configured) {
    const candidates = [
        resolveAwsPath(configured),
        GLib.find_program_in_path('aws'),
        GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'aws']),
        '/usr/local/bin/aws',
        '/usr/bin/aws',
        '/snap/bin/aws',
    ];
    for (const candidate of candidates) {
        const resolved = resolveAwsPath(candidate);
        if (resolved)
            return resolved;
    }
    return null;
}

// Minimal ~/.aws/config parser modelled on Python's configparser as botocore
// uses it: a comment is a line that starts with # or ; (inside values # is
// not a comment — sso_start_url often ends with "start#"), a key is separated
// from its value by the first = or :, key names are case-insensitive, a line
// indented deeper than the option before it is a continuation (botocore's
// nested values) and a section header may be followed by a comment.
export function parseIni(text) {
    const sections = new Map();
    let current = null;
    let optionIndent = null;
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line || line.startsWith('#') || line.startsWith(';'))
            continue;
        const header = line.match(/^\[(.+)\]/);
        if (header) {
            current = {};
            sections.set(header[1].trim(), current);
            optionIndent = null;
            continue;
        }
        if (!current)
            continue;
        const indent = raw.length - raw.trimStart().length;
        if (optionIndent !== null && indent > optionIndent)
            continue;
        const option = line.match(/^([^=:]*?)\s*[=:]\s*(.*)$/);
        if (!option)
            continue;
        current[option[1].trim().toLowerCase()] = option[2].trim();
        optionIndent = indent;
    }
    return sections;
}

// Splits a section header the way botocore does (shlex.split): whitespace
// separates tokens, single and double quotes group them. Returns null when a
// quote is left open.
export function splitHeader(header) {
    const tokens = [];
    let current = null;
    let quote = null;
    for (const ch of header) {
        if (quote) {
            if (ch === quote)
                quote = null;
            else
                current += ch;
        } else if (ch === '"' || ch === '\'') {
            quote = ch;
            current ??= '';
        } else if (/\s/.test(ch)) {
            if (current !== null)
                tokens.push(current);
            current = null;
        } else {
            current = (current ?? '') + ch;
        }
    }
    if (quote)
        return null;
    if (current !== null)
        tokens.push(current);
    return tokens;
}

// A profile can serve as an STS probe of its session only when it resolves
// credentials through the SSO token itself: a "login-only" profile without
// account and role makes the CLI report "Unable to locate credentials", and
// role chaining or credential_process would test something else entirely.
function isProbeProfile(kv) {
    return !!kv.sso_account_id && !!kv.sso_role_name && !kv.role_arn && !kv.credential_process;
}

function newSession(name, kv, cacheKey, loginArgs, legacy) {
    return {
        name,
        legacy,
        region: kv.sso_region ?? null,
        startUrl: kv.sso_start_url ?? null,
        profiles: [],
        profileDetails: [],
        probeProfile: null,
        cacheKey,
        loginArgs,
    };
}

// A session is the unit of login: an [sso-session NAME] (cache keyed by
// sha1(NAME)) or a group of legacy profiles sharing an sso_start_url (cache
// keyed by sha1(url)). Section headers are interpreted like botocore does:
// `[sso-session "my sso"]` is the session `my sso`, `[profile a b]` is ignored.
export function discoverSessions(configText, warn = console.warn) {
    const ini = parseIni(configText);
    const sessions = new Map();
    const profiles = [];

    for (const [section, kv] of ini) {
        const parts = splitHeader(section);
        if (!parts)
            continue;
        if (parts.length === 2 && parts[0] === 'sso-session')
            sessions.set(`session:${parts[1]}`, newSession(parts[1], kv, sha1(parts[1]), ['--sso-session', parts[1]], false));
        else if (parts.length === 2 && parts[0] === 'profile')
            profiles.push([parts[1], kv]);
        else if (parts.length === 1 && parts[0] === 'default')
            profiles.push(['default', kv]);
    }

    for (const [profile, kv] of profiles) {
        let session;
        if (kv.sso_session) {
            session = sessions.get(`session:${kv.sso_session}`);
            if (!session) {
                warn(`aws-sso-indicator: profile ${profile} refers to the undefined sso-session ${kv.sso_session}`);
                continue;
            }
        } else if (kv.sso_start_url) {
            const key = `legacy:${kv.sso_start_url}`;
            if (!sessions.has(key))
                sessions.set(key, newSession(profile, kv, sha1(kv.sso_start_url), ['--profile', profile], true));
            session = sessions.get(key);
        } else {
            continue;
        }
        session.profiles.push(profile);
        session.profileDetails.push({
            name: profile,
            accountId: kv.sso_account_id ?? null,
            roleName: kv.sso_role_name ?? null,
            region: kv.region ?? null,
        });
        if (!session.probeProfile && isProbeProfile(kv))
            session.probeProfile = profile;
    }

    return [...sessions.values()];
}

// botocore's SSOCredentialFetcher._create_cache_key: the sha1 of the compact
// JSON of accountId, roleName and either sessionName (sso-session profiles)
// or startUrl (legacy profiles), keys sorted.
export function roleCredentialsCacheKey({accountId, roleName, sessionName = null, startUrl = null}) {
    const args = {accountId, roleName};
    if (sessionName)
        args.sessionName = sessionName;
    else
        args.startUrl = startUrl;
    const sorted = Object.fromEntries(Object.entries(args).sort(([a], [b]) => a < b ? -1 : 1));
    return sha1(JSON.stringify(sorted));
}

// The role credential cache files the CLI may have written for a session's
// profiles (~/.aws/cli/cache/<key>.json).
export function roleCredentialsCacheFiles(session) {
    return session.profileDetails
        .filter(p => p.accountId && p.roleName)
        .map(p => GLib.build_filenamev([CLI_CACHE_DIR, `${roleCredentialsCacheKey({
            accountId: p.accountId,
            roleName: p.roleName,
            sessionName: session.legacy ? null : session.name,
            startUrl: session.legacy ? session.startUrl : null,
        })}.json`]));
}
