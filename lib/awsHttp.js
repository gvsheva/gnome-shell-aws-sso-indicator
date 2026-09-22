// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// HTTPS calls to AWS made directly from the shell process with libsoup 3:
// the SSO portal Logout for a single token and the console federation
// endpoint. `hooks` exist so that the headless tests can point the calls at
// a local server and capture the URLs that would open in the browser.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {portalEndpoint, signinEndpoint} from './state.js';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');

export const hooks = {
    portalEndpoint,
    signinEndpoint,
    openUri(uri, launchContext) {
        Gio.AppInfo.launch_default_for_uri(uri, launchContext);
    },
};

export function newHttpSession() {
    return new Soup.Session({timeout: 30, user_agent: 'aws-sso-indicator'});
}

// POST /logout with the bearer token, like the CLI's SSOTokenSweeper does.
// A 401 means the token is invalid already — as good as a logout.
export async function portalLogout(session, accessToken, region) {
    const message = Soup.Message.new('POST', `${hooks.portalEndpoint(region)}/logout`);
    message.get_request_headers().append('x-amz-sso_bearer_token', accessToken);
    await session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, null);
    const status = message.get_status();
    if (status !== 200 && status !== 401)
        throw new Error(`portal logout failed with HTTP ${status}`);
    return status;
}

// Exchanges temporary role credentials for a federation sign-in token.
// SessionDuration must not be sent for Identity Center credentials.
export async function fetchSigninToken(session, {accessKeyId, secretAccessKey, sessionToken}, region) {
    const form = Soup.form_encode_hash({
        Action: 'getSigninToken',
        Session: JSON.stringify({sessionId: accessKeyId, sessionKey: secretAccessKey, sessionToken}),
    });
    const message = Soup.Message.new_from_encoded_form('POST', hooks.signinEndpoint(region), form);
    const bytes = await session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, null);
    if (message.get_status() !== 200)
        throw new Error(`federation endpoint answered HTTP ${message.get_status()}`);
    const body = new TextDecoder().decode(bytes.get_data() ?? new Uint8Array());
    const token = JSON.parse(body).SigninToken;
    if (typeof token !== 'string' || !token)
        throw new Error('federation endpoint returned no SigninToken');
    return token;
}
