# AWS SSO Indicator

A GNOME Shell extension that shows the state of your AWS SSO (IAM Identity
Center) sessions in the top panel and lets you log in or out with a click.

If you have several `[sso-session]` entries in `~/.aws/config` and keep
forgetting which of them you already logged into today, this is for you.

## What it does

- Reads every `[sso-session]` from `~/.aws/config` (legacy profiles with
  `sso_start_url` are grouped by start URL) and shows one row per session in
  a panel menu: a green check when the session is alive, a red cross when a
  login is required, a question mark when there is no token at all.
- The panel icon turns red as soon as any session needs a login, and the
  label lists those sessions (`AWS · prod, dev`).
- Clicking a session runs `aws sso login --sso-session <name>` in the
  background. A notification with an “Open page” button appears in case the
  browser did not open by itself; another click on the same row cancels the
  login.
- “Log in to all expired sessions” runs the logins one after another.
- “Log out of all sessions” runs `aws sso logout` (the CLI has no per-session
  logout: it ends every SSO session and clears the token and role credential
  caches).
- “Check again” re-reads the config and re-probes every session;
  “Preferences…” opens the preferences dialog.
- The state is re-checked periodically, whenever the menu is opened, and
  immediately when `~/.aws/config` or `~/.aws/sso/cache` changes — so a login
  done in a terminal is reflected right away.

## How the state is determined

The token cache `~/.aws/sso/cache/<sha1(session name)>.json` holds an access
token that lives for about an hour, but the CLI refreshes it silently with the
refresh token for as long as the Identity Center session is alive. An expired
`expiresAt` therefore does not mean a login is required.

When the cached access token has expired, the extension runs
`aws sts get-caller-identity --profile <first profile of the session>`. The
CLI either refreshes the token quietly (and the session is reported as alive)
or fails with a “token expired / refresh failed” error (and the session is
reported as needing a login). If `registrationExpiresAt` has passed, the
refresh token is certainly dead and STS is not called at all.

There is one trap: the CLI also caches role credentials in
`~/.aws/cli/cache`, valid for up to 12 hours, and uses them without touching
the SSO token. To make STS a real probe of the SSO session, the check runs
with a separate `HOME` (`~/.cache/aws-sso-indicator/home`) where
`.aws/sso/cache` is a symlink to the real token cache and `.aws/cli/cache` is
emptied before and after every probe. `AWS_CONFIG_FILE` and
`AWS_SHARED_CREDENTIALS_FILE` still point at the real files. Failed probes are
retried at most every 15 minutes unless the cache file changes.

Logins and logouts run with the real `HOME`.

## Requirements

- GNOME Shell 48, 49 or 50.
- AWS CLI v2 with `[sso-session]`-style configuration. The `aws` binary is
  looked up in `PATH`, `~/.local/bin`, `/usr/local/bin`, `/usr/bin` and
  `/snap/bin`; the path can also be set explicitly in the preferences.
- For building: `glib-compile-schemas` and `msgfmt` (gettext).

## Installation

From a checkout, with the extension directory pointing at the working copy:

```sh
git clone <this repository> gnome-shell-aws-sso-indicator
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

- **Sessions** — a switch per session found in `~/.aws/config`. Disabled
  sessions are neither shown nor checked (they are still logged out by “Log
  out of all sessions”, since that is what `aws sso logout` does).
- **Check interval** — minutes between periodic checks (default 5).
- **Path to aws** — leave empty for automatic lookup.
- **Label next to the icon** — always, only when a login is required, or
  never.

Settings are stored in GSettings under
`org.gnome.shell.extensions.aws-sso-indicator`.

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

`tests/run.sh` runs the extension in a headless GNOME Shell
(`gnome-shell-test-tool --headless` inside `dbus-run-session`) against a fake
`HOME` with a fake `aws`, and exercises state detection, login, logout,
notifications, settings changes and the cache monitor. `tests/run.sh real`
loads your actual `~/.aws` and only reports the detected state (no login or
logout is performed). Logs and screenshots go to
`/tmp/aws-sso-indicator-tests`.

The shell caches ES modules, so after changing `extension.js` a Wayland
session has to be restarted to load the new code; `prefs.js` runs in a
separate process and is reloaded every time the preferences are opened.

## Security note

The extension is only active in the regular user session: it is disabled while
the screen is locked, so nothing can be logged in or out from the lock screen.
A login that is already in progress when the screen locks finishes in the
background and is picked up by the cache monitor after unlocking.

## Limitations

- Logout is global — a consequence of `aws sso logout`.
- Sessions without any profile cannot be probed with STS; an expired token is
  then reported as needing a login without trying to refresh it.
- The panel shows the state of the token cache on this machine; it does not
  know about sessions ended elsewhere until a probe fails.

## License

GPL-2.0-or-later. See [LICENSE](LICENSE).
