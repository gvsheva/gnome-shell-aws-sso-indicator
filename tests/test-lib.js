// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// Unit tests of the pure logic in lib/. They need no shell:
//   gjs -m tests/test-lib.js
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import System from 'system';

import {
    AWS_CONFIG_PATH, CLI_CACHE_DIR, discoverSessions, expandPath, findAws, getConfigPath,
    getCredentialsPath, parseIni, resolveAwsPath, roleCredentialsCacheFiles, roleCredentialsCacheKey,
    sha1, splitHeader,
} from '../lib/awsConfig.js';
import {
    TOKEN_MARGIN_SEC, classifyProbeOutput, classifyToken, consoleDestination, extractUserCode,
    isSameLocalDay, lastNonEmptyLine, parseIsoUnix, parseStsIdentity, partitionOf, portalEndpoint,
    signinEndpoint, signinUrl, splitDuration, tokenFromCache,
} from '../lib/state.js';

let failures = 0;
let passes = 0;

function check(cond, msg) {
    if (cond)
        passes++;
    else
        failures++;
    print(`${cond ? 'PASS' : 'FAIL'}: ${msg}`);
}

function eq(actual, expected, msg) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    check(a === e, a === e ? msg : `${msg}: got ${a}, want ${e}`);
}

// --- parseIni -------------------------------------------------------------

{
    const ini = parseIni([
        '# comment',
        '; another',
        '[profile one]',
        'sso_start_url = https://x.awsapps.com/start#',
        'Region: eu-west-1',
        'weird = a=b',
        's3 =',
        '    max_concurrent_requests = 20',
        '    other = 1',
        'after = nested',
        '[profile two] # trailing comment',
        '  indented = yes',
        '  also = yes',
        'garbage line without delimiter',
        '',
    ].join('\n'));
    eq([...ini.keys()], ['profile one', 'profile two'], 'sections');
    const one = ini.get('profile one');
    eq(one.sso_start_url, 'https://x.awsapps.com/start#', '# inside a value is kept');
    eq(one.region, 'eu-west-1', 'key: value with a colon, key lowercased');
    eq(one.weird, 'a=b', 'value may contain =');
    eq(one.s3, '', 'nested option has an empty top-level value');
    eq(one.max_concurrent_requests, undefined, 'continuation lines are not top-level keys');
    eq(one.after, 'nested', 'parsing resumes after a nested block');
    const two = ini.get('profile two');
    eq(two, {indented: 'yes', also: 'yes'}, 'header with trailing comment; consistently indented keys');
}

// --- splitHeader ----------------------------------------------------------

eq(splitHeader('profile dev'), ['profile', 'dev'], 'plain header');
eq(splitHeader('sso-session "my sso"'), ['sso-session', 'my sso'], 'double quotes');
eq(splitHeader("profile 'a b'"), ['profile', 'a b'], 'single quotes');
eq(splitHeader('profile a b'), ['profile', 'a', 'b'], 'three tokens');
eq(splitHeader('  default  '), ['default'], 'surrounding whitespace');
eq(splitHeader('profile "open'), null, 'unbalanced quote');

// --- discoverSessions -----------------------------------------------------

{
    const warnings = [];
    const sessions = discoverSessions([
        '[sso-session corp]',
        'sso_start_url = https://corp.awsapps.com/start#',
        'sso_region = eu-central-1',
        '[profile corp]',
        'sso_session = corp',
        '[profile chained]',
        'sso_session = corp',
        'sso_account_id = 1',
        'sso_role_name = R',
        'role_arn = arn:aws:iam::2:role/X',
        '[profile corp-admin]',
        'sso_session = corp',
        'sso_account_id = 1',
        'sso_role_name = Admin',
        '[default]',
        'sso_session = corp',
        'sso_account_id = 3',
        'sso_role_name = R',
        '[sso-session "my sso"]',
        'sso_start_url = https://my.awsapps.com/start#',
        '[profile mine]',
        'SSO_SESSION = my sso',
        '[profile dangling]',
        'sso_session = nowhere',
        '[profile a b]',
        'sso_session = corp',
        '[profile old-a]',
        'sso_start_url = https://legacy.awsapps.com/start',
        'sso_region = us-east-1',
        'sso_account_id = 4',
        'sso_role_name = R',
        '[profile old-b]',
        'sso_start_url = https://legacy.awsapps.com/start',
        '[profile plain]',
        'region = eu-north-1',
    ].join('\n'), m => warnings.push(m));

    eq(sessions.map(s => s.name), ['corp', 'my sso', 'old-a'], 'sessions in config order, legacy grouped');
    const [corp, mine, legacy] = sessions;
    eq(corp.profiles, ['corp', 'chained', 'corp-admin', 'default'], 'all profiles of a session, [default] included');
    eq(corp.probeProfile, 'corp-admin', 'login-only and role-chained profiles are skipped for the probe');
    eq(corp.region, 'eu-central-1', 'session region');
    eq(corp.cacheKey, sha1('corp'), 'cache key is sha1 of the session name');
    eq(corp.loginArgs, ['--sso-session', 'corp'], 'login args');
    eq(mine.cacheKey, sha1('my sso'), 'quoted session name is unquoted for the cache key');
    eq(mine.profiles, ['mine'], 'profile refers to the unquoted name (key case-insensitive)');
    eq(mine.probeProfile, null, 'no probe profile');
    eq(legacy.profiles, ['old-a', 'old-b'], 'legacy profiles grouped by start URL');
    eq(legacy.cacheKey, sha1('https://legacy.awsapps.com/start'), 'legacy cache key is sha1 of the start URL');
    eq(legacy.loginArgs, ['--profile', 'old-a'], 'legacy login uses the first profile');
    eq(legacy.probeProfile, 'old-a', 'legacy probe profile');
    eq(legacy.region, 'us-east-1', 'legacy region');
    eq(corp.legacy, false, 'sso-session is not legacy');
    eq(legacy.legacy, true, 'start-url group is legacy');
    eq(corp.profileDetails.map(p => p.name), corp.profiles, 'profile details in profile order');
    eq(corp.profileDetails[2], {name: 'corp-admin', accountId: '1', roleName: 'Admin', region: null}, 'profile details carry account and role');
    eq(corp.profileDetails[0], {name: 'corp', accountId: null, roleName: null, region: null}, 'login-only profile has no account');
    eq(legacy.profileDetails[0].region, null, 'profile region is the profile\'s own region key');
    eq(roleCredentialsCacheFiles(corp).length, 3, 'one credentials cache file per profile with account and role');
    check(roleCredentialsCacheFiles(corp).every(f => f.startsWith(`${CLI_CACHE_DIR}/`) && f.endsWith('.json')), 'cache files live in ~/.aws/cli/cache');
    check(warnings.length === 1 && warnings[0].includes('dangling') && warnings[0].includes('nowhere'), `dangling sso_session reference is reported: ${warnings}`);
}

// --- paths ----------------------------------------------------------------

{
    const home = GLib.get_home_dir();
    eq(expandPath('~/x/y'), `${home}/x/y`, '~ expanded');
    eq(expandPath('~user/x'), '~user/x', '~user is left alone');
    GLib.setenv('AWS_SSO_TEST_DIR', '/opt/dir', true);
    eq(expandPath('$AWS_SSO_TEST_DIR/aws'), '/opt/dir/aws', '$VAR expanded');
    // eslint-disable-next-line no-template-curly-in-string -- shell syntax
    eq(expandPath('${AWS_SSO_TEST_DIR}/aws'), '/opt/dir/aws', '${VAR} expanded');
    eq(expandPath('$AWS_SSO_TEST_UNSET/aws'), '$AWS_SSO_TEST_UNSET/aws', 'unknown variable kept');

    const dir = GLib.dir_make_tmp('aws-sso-test-XXXXXX');
    const exe = GLib.build_filenamev([dir, 'aws']);
    GLib.file_set_contents(exe, '#!/bin/sh\nexit 0\n');
    GLib.chmod(exe, 0o755);
    const plain = GLib.build_filenamev([dir, 'plain']);
    GLib.file_set_contents(plain, 'x');
    GLib.setenv('AWS_SSO_TEST_DIR', dir, true);
    eq(resolveAwsPath(exe), exe, 'executable file resolves');
    eq(resolveAwsPath(`  ${exe} `), exe, 'surrounding whitespace ignored');
    eq(resolveAwsPath('$AWS_SSO_TEST_DIR/aws'), exe, 'variables expanded');
    eq(resolveAwsPath(dir), null, 'a directory is not an aws binary');
    eq(resolveAwsPath(plain), null, 'a non-executable file is not an aws binary');
    eq(resolveAwsPath(''), null, 'empty path');
    eq(resolveAwsPath(null), null, 'null path');
    eq(findAws(exe), exe, 'configured path wins');
    const fallback = findAws(dir);
    check(fallback === null || fallback !== dir, `an unusable configured path falls back to auto-detection: ${fallback}`);
    for (const f of [exe, plain])
        Gio.File.new_for_path(f).delete(null);
    Gio.File.new_for_path(dir).delete(null);
}

// --- timestamps and token classification ----------------------------------

eq(parseIsoUnix('2026-09-18T10:45:59Z'), 1789987559 - 1789987559 + Math.floor(GLib.DateTime.new_utc(2026, 9, 18, 10, 45, 59).to_unix()), 'ISO 8601 with Z');
eq(parseIsoUnix('2026-09-18T10:45:59UTC'), parseIsoUnix('2026-09-18T10:45:59Z'), 'UTC suffix of old CLI releases');
eq(parseIsoUnix('not a date'), null, 'garbage → null');
eq(parseIsoUnix(''), null, 'empty → null');
eq(parseIsoUnix(undefined), null, 'missing → null');

{
    const now = 1_800_000_000;
    const iso = unix => GLib.DateTime.new_from_unix_utc(unix).format_iso8601();
    const full = (exp, reg) => tokenFromCache({
        accessToken: 't', refreshToken: 'r', clientId: 'c', clientSecret: 's',
        expiresAt: iso(now + exp), registrationExpiresAt: iso(now + reg),
    }, 42);
    eq(full(3600, 86400).canRefresh, true, 'all refresh fields → refreshable');
    eq(full(3600, 86400).mtime, 42, 'mtime carried');
    eq(classifyToken(full(3600, 86400), now), {state: 'ok', reason: 'valid'}, 'valid token → ok');
    eq(classifyToken(full(TOKEN_MARGIN_SEC + 1, 86400), now).state, 'ok', 'just outside the margin → ok');
    eq(classifyToken(full(TOKEN_MARGIN_SEC, 86400), now), null, 'inside the margin → probe');
    eq(classifyToken(full(-300, 86400), now), null, 'expired but refreshable → probe');
    eq(classifyToken(full(-300, -1), now), {state: 'expired', reason: 'registration-expired'}, 'registration expired → expired without probe');
    const legacy = tokenFromCache({accessToken: 't', expiresAt: iso(now - 300)}, 1);
    eq(legacy.canRefresh, false, 'legacy token is not refreshable');
    eq(classifyToken(legacy, now), {state: 'expired', reason: 'not-refreshable'}, 'expired legacy token → expired without probe');
    const partial = tokenFromCache({accessToken: 't', refreshToken: 'r', registrationExpiresAt: iso(now + 86400), expiresAt: iso(now - 300)}, 1);
    eq(classifyToken(partial, now).reason, 'not-refreshable', 'clientId/clientSecret missing → not refreshable');
    eq(classifyToken(null, now), {state: 'missing', reason: 'no-token'}, 'no file → missing');
    eq(classifyToken(tokenFromCache({expiresAt: 'bogus', refreshToken: 'r', clientId: 'c', clientSecret: 's', registrationExpiresAt: iso(now + 1)}, 1), now), null, 'unparseable expiresAt → probe');
}

// --- probe output classification ------------------------------------------

eq(lastNonEmptyLine('a\n\n b \n\n'), 'b', 'last non-empty line, trimmed');
eq(classifyProbeOutput({ok: true, output: '{"UserId": "x"}\n'}).result, 'ok', 'success');
eq(classifyProbeOutput({ok: false, output: '', timedOut: true}).result, 'timeout', 'timeout');
for (const line of [
    'Error when retrieving token from sso: Token has expired and refresh failed',
    'Error loading SSO Token: Token for corp does not exist. Try running `aws sso login`.',
    'The SSO session associated with this profile has expired or is otherwise invalid. To refresh this SSO session run aws sso login with the corresponding profile.',
    'An error occurred (UnauthorizedException) when calling the GetRoleCredentials operation: Session token not found or invalid',
    'Error when retrieving token from sso: invalid_grant',
])
    eq(classifyProbeOutput({ok: false, output: `warning\n${line}\n`}), {result: 'expired', message: line}, `expired: ${line.slice(0, 40)}`);
eq(classifyProbeOutput({ok: false, output: 'Could not connect to the endpoint URL: "https://oidc.eu-west-1.amazonaws.com/token"'}).result, 'offline', 'offline: endpoint');
eq(classifyProbeOutput({ok: false, output: 'Connect timeout on endpoint URL: "https://sts.eu-west-1.amazonaws.com/"'}).result, 'offline', 'offline: connect timeout');
eq(classifyProbeOutput({ok: false, output: 'Unable to locate credentials. You can configure credentials by running "aws configure".'}).result, 'unusable-profile', 'login-only profile');
eq(classifyProbeOutput({ok: false, output: 'The config profile (x) could not be found'}).result, 'unusable-profile', 'unknown profile');
eq(classifyProbeOutput({ok: false, output: 'Missing required configuration: sso_role_name\n'}).result, 'unusable-profile', 'incomplete profile');
eq(classifyProbeOutput({ok: false, output: 'something else entirely\n'}), {result: 'error', message: 'something else entirely'}, 'fallback');

{
    const now = Math.floor(GLib.get_real_time() / 1e6);
    check(isSameLocalDay(now, now), 'same instant is the same day');
    check(!isSameLocalDay(now + 2 * 86400, now), 'two days later is not the same day');
}


// --- role credential cache keys (botocore SSOCredentialFetcher) -----------

eq(roleCredentialsCacheKey({accountId: '123456789012', roleName: 'Admin', sessionName: 'corp'}),
    '8457bc68cf9d4aa8d629a61563948e8bd3159d49', 'cache key of an sso-session profile matches botocore');
eq(roleCredentialsCacheKey({accountId: '123456789012', roleName: 'Admin', startUrl: 'https://legacy.awsapps.com/start'}),
    '4b6ae814e6977af5e6951f29c843e3ec1789ce84', 'cache key of a legacy profile matches botocore');
{
    const [session] = discoverSessions([
        '[sso-session corp]', 'sso_start_url = https://corp.awsapps.com/start#',
        '[profile admin]', 'sso_session = corp', 'sso_account_id = 123456789012', 'sso_role_name = Admin',
    ].join('\n'));
    eq(roleCredentialsCacheFiles(session), [`${CLI_CACHE_DIR}/8457bc68cf9d4aa8d629a61563948e8bd3159d49.json`], 'cache file path of a session profile');
}

// --- config paths ---------------------------------------------------------

eq(getConfigPath(''), AWS_CONFIG_PATH, 'empty setting → default config path');
eq(getConfigPath('  '), AWS_CONFIG_PATH, 'blank setting → default config path');
eq(getConfigPath('~/x/config'), `${GLib.get_home_dir()}/x/config`, 'configured config path is expanded');
eq(getCredentialsPath('/tmp/creds'), '/tmp/creds', 'configured credentials path');

// --- identity, durations, endpoints ---------------------------------------

eq(parseStsIdentity('{"UserId":"x","Account":"2","Arn":"arn:aws:sts::2:assumed-role/R/u"}\n'),
    {account: '2', arn: 'arn:aws:sts::2:assumed-role/R/u', role: 'R'}, 'identity of an assumed role');
eq(parseStsIdentity('warning line\n{"Account":"3","Arn":"arn:aws:iam::3:user/bob"}'),
    {account: '3', arn: 'arn:aws:iam::3:user/bob', role: 'bob'}, 'identity of a user, warnings skipped');
eq(parseStsIdentity('not json'), null, 'no identity in garbage');
eq(parseStsIdentity('{"Account": 5}'), null, 'no identity without an Arn');

eq(splitDuration(42 * 60 + 30), {days: 0, hours: 0, minutes: 42}, '42 min');
eq(splitDuration(3 * 3600 + 5 * 60), {days: 0, hours: 3, minutes: 5}, '3 h 05 min');
eq(splitDuration(2 * 86400 + 3 * 3600 + 59 * 60), {days: 2, hours: 3, minutes: 59}, '2 d 3 h');
eq(splitDuration(-100), {days: 0, hours: 0, minutes: 0}, 'never negative');

eq(extractUserCode('Then enter the code: ABCD-EFGH'), 'ABCD-EFGH', 'device code extracted');
eq(extractUserCode('https://device.sso.eu-west-1.amazonaws.com/?user_code=WXYZ-1234 code'), 'WXYZ-1234', 'device code from the URL line');
eq(extractUserCode('Successfully logged into Start URL: https://x.awsapps.com/start#'), null, 'no code on other lines');

eq(partitionOf('eu-west-1'), 'aws', 'standard partition');
eq(partitionOf('us-gov-west-1'), 'aws-us-gov', 'GovCloud partition');
eq(partitionOf('cn-north-1'), 'aws-cn', 'China partition');
eq(portalEndpoint('eu-west-1'), 'https://portal.sso.eu-west-1.amazonaws.com', 'portal endpoint');
eq(portalEndpoint('cn-north-1'), 'https://portal.sso.cn-north-1.amazonaws.com.cn', 'China portal endpoint');
eq(signinEndpoint('eu-west-1'), 'https://signin.aws.amazon.com/federation', 'federation endpoint');
eq(signinEndpoint('us-gov-west-1'), 'https://signin.amazonaws-us-gov.com/federation', 'GovCloud federation endpoint');
eq(signinEndpoint('cn-north-1'), 'https://signin.amazonaws.cn/federation', 'China federation endpoint');
eq(consoleDestination('eu-west-1'), 'https://eu-west-1.console.aws.amazon.com/console/home?region=eu-west-1', 'console destination');
eq(consoleDestination('us-gov-west-1'), 'https://console.amazonaws-us-gov.com/console/home?region=us-gov-west-1', 'GovCloud console destination');
{
    const url = signinUrl('https://signin.aws.amazon.com/federation', 'tok/en+1', 'https://eu-west-1.console.aws.amazon.com/console/home?region=eu-west-1', 'aws-sso-indicator');
    eq(url, 'https://signin.aws.amazon.com/federation?Action=login&Issuer=aws-sso-indicator&Destination=https%3A%2F%2Feu-west-1.console.aws.amazon.com%2Fconsole%2Fhome%3Fregion%3Deu-west-1&SigninToken=tok%2Fen%2B1', 'sign-in URL encodes destination and token');
}

print(failures ? `RESULT: ${failures} FAILED, ${passes} passed` : `RESULT: ALL PASSED (${passes})`);
System.exit(failures ? 1 : 0);
