// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Gregory Shevchenko

// D-Bus interface for scripts and prompts, exported on the shell's session
// bus connection (the name org.gnome.Shell belongs to the shell already):
//   gdbus call --session --dest org.gnome.Shell \
//     --object-path /org/gnome/Shell/Extensions/AwsSsoIndicator \
//     --method org.gnome.Shell.Extensions.AwsSsoIndicator.GetSessions

import Gio from 'gi://Gio';

export const DBUS_PATH = '/org/gnome/Shell/Extensions/AwsSsoIndicator';
export const DBUS_INTERFACE = 'org.gnome.Shell.Extensions.AwsSsoIndicator';

const INTERFACE_XML = `
<node>
  <interface name="${DBUS_INTERFACE}">
    <method name="GetSessions">
      <arg type="a(sss)" direction="out" name="sessions"/>
    </method>
    <method name="Login">
      <arg type="s" direction="in" name="name"/>
    </method>
    <method name="Logout">
      <arg type="s" direction="in" name="name"/>
    </method>
    <method name="Refresh"/>
    <signal name="StateChanged"/>
  </interface>
</node>`;

export class DBusService {
    constructor(indicator) {
        this._indicator = indicator;
        this._impl = Gio.DBusExportedObject.wrapJSObject(INTERFACE_XML, this);
    }

    export() {
        this._impl.export(Gio.DBus.session, DBUS_PATH);
    }

    unexport() {
        this._impl.unexport();
    }

    emitStateChanged() {
        this._impl.emit_signal('StateChanged', null);
    }

    // (name, state, detail) for every visible session
    GetSessions() {
        return this._indicator.sessions.map(s => [s.name, s.state, s.detail]);
    }

    Login(name) {
        this._indicator.loginByName(name);
    }

    // An empty name logs out of all sessions.
    Logout(name) {
        this._indicator.logoutByName(name);
    }

    Refresh() {
        this._indicator.refresh();
    }
}
