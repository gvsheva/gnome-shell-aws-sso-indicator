// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Pure state logic shared by extension.js and the unit tests: token
// timestamps, the decision whether a cached token needs an STS probe, the
// classification of `aws sts get-caller-identity` output and the AWS
// endpoints. GLib only and no gettext — the caller maps the returned codes
// to user-visible strings.

import GLib from 'gi://GLib';

export const TOKEN_MARGIN_SEC = 60;

// botocore's SSOTokenProvider only attempts a refresh when all of these are
// present in the cache file (legacy tokens have none of them).
const REFRESH_FIELDS = ['refreshToken', 'clientId', 'clientSecret', 'registrationExpiresAt'];

// The CLI writes `2026-09-18T10:45:59Z`; releases 2.0.x wrote `…T10:45:59UTC`.
export function parseIsoUnix(text) {
    if (typeof text !== 'string' || !text)
        return null;
    return GLib.DateTime.new_from_iso8601(text.replace(/UTC$/, 'Z'), null)?.to_unix() ?? null;
}

// Summary of a token cache file (parsed JSON plus the file's mtime).
export function tokenFromCache(data, mtime) {
    return {
        expiresAt: parseIsoUnix(data.expiresAt),
        registrationExpiresAt: parseIsoUnix(data.registrationExpiresAt),
        canRefresh: REFRESH_FIELDS.every(k => !!data[k]),
        mtime,
    };
}

// Decides from the cache file alone. Returns {state, reason}, or null when
// only an STS probe can tell whether the CLI is able to refresh the token.
export function classifyToken(token, now) {
    if (!token)
        return {state: 'missing', reason: 'no-token'};
    if (token.expiresAt && token.expiresAt > now + TOKEN_MARGIN_SEC)
        return {state: 'ok', reason: 'valid'};
    if (!token.canRefresh)
        return {state: 'expired', reason: 'not-refreshable'};
    if (token.registrationExpiresAt && token.registrationExpiresAt < now)
        return {state: 'expired', reason: 'registration-expired'};
    return null;
}

export function lastNonEmptyLine(text) {
    return text.split('\n').map(l => l.trim()).filter(Boolean).pop() ?? '';
}

const EXPIRED_RE = /expired|refresh failed|does not exist|Error loading SSO Token|sso login|invalid_grant|UnauthorizedException/i;
const OFFLINE_RE = /Could not connect to the endpoint|EndpointConnectionError|Name or service not known|Temporary failure in name resolution|Network is unreachable|Connect timeout|Read timeout/i;
const UNUSABLE_RE = /Unable to locate credentials|missing required configuration|InvalidConfigError|ProfileNotFound|could not be found/i;

// Classifies the outcome of `aws sts get-caller-identity`. `result` is one of
// ok, expired, offline, timeout, unusable-profile or error; `message` is the
// last non-empty line of the CLI output.
export function classifyProbeOutput({ok, output = '', timedOut = false}) {
    const message = lastNonEmptyLine(output);
    if (ok)
        return {result: 'ok', message};
    if (timedOut)
        return {result: 'timeout', message};
    if (EXPIRED_RE.test(message))
        return {result: 'expired', message};
    if (OFFLINE_RE.test(output))
        return {result: 'offline', message};
    if (UNUSABLE_RE.test(output))
        return {result: 'unusable-profile', message};
    return {result: 'error', message};
}

// The JSON object in the output of `aws sts get-caller-identity` (warnings
// may precede it): {account, arn, role}, or null.
export function parseStsIdentity(output) {
    const start = output.indexOf('{');
    const end = output.lastIndexOf('}');
    if (start < 0 || end < start)
        return null;
    let data;
    try {
        data = JSON.parse(output.slice(start, end + 1));
    } catch {
        return null;
    }
    if (typeof data?.Account !== 'string' || typeof data?.Arn !== 'string')
        return null;
    const role = data.Arn.match(/:assumed-role\/([^/]+)\//)?.[1] ?? data.Arn.split('/').pop();
    return {account: data.Account, arn: data.Arn, role};
}

// True when `unix` falls on the same local calendar day as `nowUnix`.
export function isSameLocalDay(unix, nowUnix) {
    const a = GLib.DateTime.new_from_unix_local(unix);
    const b = GLib.DateTime.new_from_unix_local(nowUnix);
    return a.get_year() === b.get_year() && a.get_day_of_year() === b.get_day_of_year();
}

// Whole days, hours and minutes of a duration, never negative.
export function splitDuration(seconds) {
    const total = Math.max(0, Math.round(seconds));
    return {
        days: Math.floor(total / 86400),
        hours: Math.floor(total % 86400 / 3600),
        minutes: Math.floor(total % 3600 / 60),
    };
}

// The device-code login prints "Then enter the code: ABCD-EFGH".
export function extractUserCode(line) {
    if (!/code/i.test(line))
        return null;
    return line.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/)?.[1] ?? null;
}

export function partitionOf(region) {
    if (region?.startsWith('us-gov-'))
        return 'aws-us-gov';
    if (region?.startsWith('cn-'))
        return 'aws-cn';
    return 'aws';
}

// The SSO portal (bearer-token API) of a region.
export function portalEndpoint(region) {
    const suffix = partitionOf(region) === 'aws-cn' ? 'amazonaws.com.cn' : 'amazonaws.com';
    return `https://portal.sso.${region}.${suffix}`;
}

// The console federation endpoint of a region's partition.
export function signinEndpoint(region) {
    switch (partitionOf(region)) {
    case 'aws-us-gov':
        return 'https://signin.amazonaws-us-gov.com/federation';
    case 'aws-cn':
        return 'https://signin.amazonaws.cn/federation';
    default:
        return 'https://signin.aws.amazon.com/federation';
    }
}

// The console home page of a region.
export function consoleDestination(region) {
    switch (partitionOf(region)) {
    case 'aws-us-gov':
        return `https://console.amazonaws-us-gov.com/console/home?region=${region}`;
    case 'aws-cn':
        return `https://console.amazonaws.cn/console/home?region=${region}`;
    default:
        return `https://${region}.console.aws.amazon.com/console/home?region=${region}`;
    }
}

// The single-use sign-in URL that opens the console with a federation token.
export function signinUrl(endpoint, signinToken, destination, issuer) {
    const encode = s => GLib.Uri.escape_string(s, null, false);
    return `${endpoint}?Action=login&Issuer=${encode(issuer)}&Destination=${encode(destination)}&SigninToken=${encode(signinToken)}`;
}
