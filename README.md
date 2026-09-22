# AWS SSO Indicator

A GNOME Shell extension that shows the state of your AWS SSO (IAM Identity
Center) sessions in the top panel and lets you log in or out, open the
console and reach the access portal with a click.

If you have several `[sso-session]` entries in `~/.aws/config` and keep
forgetting which of them you already logged into today, this is for you.

![The panel menu with one row per session](docs/menu.png)
![The submenu of a session: log in, profiles with console and copy buttons, access portal, logout, check](docs/submenu.png)

## What it does

- Reads every `[sso-session]` from `~/.aws/config` (legacy profiles with
  `sso_start_url` are grouped by start URL) and shows one row per session in
  a panel menu: a green check when the session is alive, a red cross when a
  login is required, a question mark when there is no token at all, a yellow
  warning when the state could not be determined (no network, for example).
- The panel icon turns into a red warning as soon as any session needs a
  login, and the label lists those sessions (`AWS · prod, dev`, at most two
  names plus `+N`).
- Every row opens a submenu with the actions of the session:
  - **Log in** runs `aws sso login --sso-session <name>` in the background.
    A notification with an “Open page” button appears in case the browser
    did not open by itself (it is withdrawn once the login is over); a second
    click cancels the login. Only one login runs at a time.
  - One entry per profile: activating it **opens the AWS console** for that
    account and role (see below); the button next to it copies
    `export AWS_PROFILE=<profile>` to the clipboard.
  - **Open access portal** opens the session's start URL.
  - **Log out of this session** ends only this session (see below).
  - **Check now** probes the session even when its token is still valid, and
    shows the identity behind it (“as Admin@123456789012”).
- “Log in to all expired sessions” runs the logins one after another.
- “Log out of all sessions” runs `aws sso logout` (every SSO session, the
  token cache and the role credential cache — what the CLI does).
- “Check again” re-reads the config and re-probes every session;
  “Preferences…” opens the preferences dialog.
- A session that was alive and needs a login again is announced with a
  notification that has a “Log in” button (and “Log in to all” when several
  sessions are affected). Once a day, after login or unlock, a reminder lists
  the sessions that need a login. Logins done in a terminal are noticed too.
- The state is re-checked periodically, whenever the menu is opened,
  immediately when `~/.aws/config` or `~/.aws/sso/cache` changes, when the
  network comes back and after the machine wakes up from suspend.
- Keyboard shortcuts can open the menu and log in to all expired sessions;
  scripts can use the D-Bus interface. Session rows and the panel button
  carry accessible names, so screen readers announce the state as well.

## How the state is determined

The token cache `~/.aws/sso/cache/<sha1(session name)>.json` holds an access
token that lives for about an hour, but the CLI refreshes it silently with the
refresh token for as long as the Identity Center session is alive. An expired
`expiresAt` therefore does not mean a login is required.

When the cached access token has expired, the extension runs
`aws sts get-caller-identity --profile <probe profile>`. The CLI either
refreshes the token quietly (and the session is reported as alive) or fails
with a “token expired / refresh failed” error (and the session is reported as
needing a login). No probe is run when the outcome is already known from the
file: if `registrationExpiresAt` has passed or the file lacks the fields the
CLI needs for a refresh (old-style tokens), the session needs a login.

The probe profile is the first profile of the session that has both
`sso_account_id` and `sso_role_name` and neither `role_arn` nor
`credential_process` — a “login-only” profile cannot be used for the check.
Sessions without such a profile are reported as needing a login as soon as
the token expires; the preferences dialog points them out.

An offline refresh fails exactly like a dead session would, so probes are
only run while GLib reports the network as available; otherwise the session
shows “no network” and is checked again as soon as the network is back.
Probes run one at a time (every `aws` call is a Python process), and a probe
that failed is not repeated for 15 minutes unless the cache file changes,
“Check again” is used or the CLI could not reach AWS at all (then after a
minute).

There is one trap: the CLI also caches role credentials in
`~/.aws/cli/cache`, valid for up to 12 hours, and uses them without touching
the SSO token. To make STS a real probe of the SSO session, the check runs
with a separate `HOME` (`~/.cache/aws-sso-indicator/home`) where
`.aws/sso/cache` is a symlink to the real token cache and `.aws/cli/cache` is
emptied before and after every probe. `AWS_CONFIG_FILE` and
`AWS_SHARED_CREDENTIALS_FILE` still point at the real files.

Logins, logouts and the console run with the real `HOME`.

## Opening the console

“Open console” asks the CLI for the temporary credentials of the profile
(`aws configure export-credentials --profile <profile> --format process`, so
the CLI's own caches and refresh logic apply), exchanges them for a sign-in
token at the AWS federation endpoint (`Action=getSigninToken`, a direct HTTPS
call from the shell process with libsoup) and opens the resulting
`Action=login` URL in the default browser. The destination is the console
home page of the profile's `region` (or the session's `sso_region`). The
credentials only pass through memory and that one HTTPS request; nothing is
written anywhere. The sign-in URL is single-use and valid for 15 minutes —
treat it like a password if you copy it.

A browser profile holds one console session at a time: opening the console
for a second account replaces the first (that is how the console works;
tools like granted use browser containers to work around it).

## Logging out of one session

The CLI has no per-session logout. The extension does for one session what
`aws sso logout` does for all of them: it calls the SSO portal's Logout API
with the session's access token (a direct HTTPS call), deletes the token file
and the role credential cache files the CLI wrote for the session's profiles
(`~/.aws/cli/cache/<key>.json`, keyed like botocore does). Other sessions are
untouched. Role credentials that were already handed out elsewhere keep
working until they expire, as with the CLI.

## Requirements

- GNOME Shell 48, 49 or 50.
- AWS CLI v2 with `[sso-session]`-style configuration. The `aws` binary is
  looked up in `PATH`, `~/.local/bin`, `/usr/local/bin`, `/usr/bin` and
  `/snap/bin`; the path can also be set explicitly in the preferences. The
  console needs `aws configure export-credentials` (CLI 2.9 or newer).
- For building: `glib-compile-schemas` and `msgfmt` (gettext).

## Installation

From a checkout, with the extension directory pointing at the working copy:

```sh
git clone https://github.com/gvsheva/gnome-shell-aws-sso-indicator.git
cd gnome-shell-aws-sso-indicator
make                      # compiles the GSettings schema and translations
ln -s "$PWD" ~/.local/share/gnome-shell/extensions/aws-sso-indicator@gvsheva
gnome-extensions enable aws-sso-indicator@gvsheva
```

Or as a bundle:

```sh
make pack                 # produces aws-sso-indicator@gvsheva.shell-extension.zip
gnome-extensions install --force aws-sso-indicator@gvsheva.shell-extension.zip
gnome-extensions enable aws-sso-indicator@gvsheva
```

On Wayland GNOME Shell only picks up newly installed extensions after you log
out and back in. If `gnome-extensions enable` reports that the extension does
not exist, that is why.

## Preferences

Open them from the Extensions app or with
`gnome-extensions prefs aws-sso-indicator@gvsheva`.

**General**

- **Sessions** — a switch per session found in the config. Disabled sessions
  are neither shown nor checked (they are still logged out by “Log out of all
  sessions”, since that is what `aws sso logout` does).
- **Check interval** — minutes between checks of the token cache (default
  5). A session whose probe failed is probed again after 15 minutes at most.
- **Path to aws** — leave empty for automatic lookup; applied with the button
  or Enter. A path that is not an executable file is flagged and ignored.
- **Files** — the config and credentials files, when they are not the
  defaults (`AWS_CONFIG_FILE` exported in a shell profile is invisible to the
  shell process).

**Panel**

- **Panel area** and **position** — left, centre or right box and the place
  inside it.
- **Monochrome icon** — no colours on the panel icon (the icon shape and the
  label still show the state).
- **Label next to the icon** — always, only when a login is required, or
  never.
- **Token expiry** — “token until 15:47” or “expires in 42 min”.

**Behaviour**

- **Notifications** — login required (with the “Log in” button), login and
  logout results, the daily reminder.
- **Authorization page** — let the CLI open the browser (default), let the
  extension open the page (`--no-browser`) or use the device code flow
  (`--use-device-code`, for machines the browser cannot reach, for example
  over SSH; the code is shown in the notification).
- **Keyboard shortcuts** — open the menu, log in to all expired sessions;
  GTK notation such as `<Super>a`, empty by default.

Settings are stored in GSettings under
`org.gnome.shell.extensions.aws-sso-indicator`.

## D-Bus

The extension exports `org.gnome.Shell.Extensions.AwsSsoIndicator` at
`/org/gnome/Shell/Extensions/AwsSsoIndicator` on the session bus (owned by
`org.gnome.Shell`): `GetSessions() → a(sss)` (name, state, detail),
`Login(name)`, `Logout(name)` (an empty name logs out of all sessions),
`Refresh()` and the signal `StateChanged`. For a shell prompt or a script:

```sh
gdbus call --session --dest org.gnome.Shell \
  --object-path /org/gnome/Shell/Extensions/AwsSsoIndicator \
  --method org.gnome.Shell.Extensions.AwsSsoIndicator.GetSessions
gdbus call --session --dest org.gnome.Shell \
  --object-path /org/gnome/Shell/Extensions/AwsSsoIndicator \
  --method org.gnome.Shell.Extensions.AwsSsoIndicator.Login prod
```

States are `ok`, `expired`, `missing`, `unknown`, `checking`, `login` and
`logout`.

## Translations

Source strings are English; translations live in `po/`. To add or update a
language:

```sh
make pot                  # regenerates po/aws-sso-indicator.pot and merges it into po/*.po
# edit po/<lang>.po
make                      # compiles locale/<lang>/LC_MESSAGES/aws-sso-indicator.mo
```

Ukrainian (`po/uk.po`) is included.

## Development and tests

- `make lint` runs ESLint with the GNOME rules (`npm install` once; the
  config is the same package GNOME Shell uses).
- `make test-unit` runs the unit tests of the pure logic in `lib/`
  (`gjs -m tests/test-lib.js`, no shell needed, under a second).
- `make test-prefs` runs `tests/run-prefs.sh`: `prefs.js` loaded through the
  real preferences dialog of the extensions service on an offscreen Broadway
  display (`gtk4-broadwayd`), with an isolated GSettings keyfile and the
  fixture config; every row is exercised in both directions.
- `make test` runs the unit and preferences tests and then `tests/run.sh`:
  the extension in a headless GNOME Shell (`gnome-shell-test-tool --headless`
  inside `dbus-run-session`) against a fake `HOME` with a fake `aws` and a
  local stand-in for the SSO portal and the federation endpoint, exercising
  state detection, the probe HOME, the submenu actions (console, portal,
  per-session logout, clipboard), notifications, login modes, settings
  changes, the cache monitor, D-Bus, disable while a login runs and the lock
  screen. It fails when a check fails.
- `tests/run.sh real` loads your actual `~/.aws`, reports the detected state
  and takes a menu screenshot. It performs no login or logout, but it does
  run the STS probes (network calls that may refresh real tokens).

Logs and screenshots go to `/tmp/aws-sso-indicator-tests`. GitHub Actions
runs the lint, the unit tests and the build; the shell tests stay local.

The shell caches ES modules, so after changing `extension.js` a Wayland
session has to be restarted to load the new code; `prefs.js` runs in a
separate process and is reloaded every time the preferences are opened.

## Security note

The extension is only active in the regular user session: it is disabled while
the screen is locked, so nothing can be logged in or out from the lock screen.
Everything the extension started stops with it: a login in progress is
cancelled when the screen locks (or the extension is disabled) and has to be
started again afterwards. The clipboard is only written on request (“Copy
AWS_PROFILE”), with a profile name, never with credentials.

## Troubleshooting

- The extension logs with the prefix `aws-sso-indicator:`:
  `journalctl -f -o cat /usr/bin/gnome-shell | grep aws-sso-indicator`.
- `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` are honoured, but only
  as seen by the GNOME Shell process — a variable exported in your shell
  profile is not visible to it; set the paths in the preferences instead.
- “no network” means GLib reports no connectivity or the CLI could not reach
  AWS; the session is checked again as soon as the network is back.
- “profile … cannot be checked” means the CLI rejected the probe profile;
  make sure it has `sso_account_id` and `sso_role_name`.
- “could not get credentials” when opening the console: the profile has no
  live SSO session, or the CLI is older than 2.9.

## Limitations

- A session whose profiles all lack `sso_account_id`/`sso_role_name` cannot
  be probed with STS and has no console entries; an expired token is then
  reported as needing a login without trying to refresh it.
- The panel shows the state of the token cache on this machine; it does not
  know about sessions ended elsewhere until a probe fails.
- One console session per browser profile (see “Opening the console”).

## License

GPL-2.0-or-later. See [LICENSE](LICENSE).
