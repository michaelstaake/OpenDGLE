# OpenDGLE

An open desktop controller for the DG-LAB Coyote 3.0 (Bluetooth name `47L121000`). The name stands for **Open** source, **DG**-**L**AB, **E**stim. At this time, the application only supports Windows PCs. Using this application and/or any e-stim device may involve risk. It comes with no warranty, and no safety is expected or implied.

## Prerequisites

- Windows 10 or 11.
- Node.js 22.12 or newer. The current LTS version is a good choice.
- To control real hardware: a DG-LAB Coyote 3.0, and a computer with Bluetooth Low Energy (built in, or a USB adapter). Pawprint buttons are optional. Without hardware you can still use the [simulator](#launch).
- Git is optional. It makes updating easier, but you can download a ZIP instead.

## Install

OpenDGLE is a desktop app that uses Node.js, Electron, and ws. There is no build step: the code you download is the code that runs. There are no published releases at this time. OpenDGLE is a rolling release: the latest version is whatever is in the main branch of this Git repository.

### 1. Install Node.js

Download the **LTS** Windows installer from [nodejs.org](https://nodejs.org/) and run it with the default options. Or, in PowerShell:

```powershell
winget install -e --id OpenJS.NodeJS.LTS
```

Then open a **new** PowerShell window and check that both commands print a version number:

```powershell
node --version
npm --version
```

`node` should report v22.12.0 or higher.

### 2. Get OpenDGLE

With [Git](https://git-scm.com/):

```powershell
git clone https://github.com/michaelstaake/OpenDGLE.git
cd OpenDGLE
```

Without Git: on the [GitHub page](https://github.com/michaelstaake/OpenDGLE), choose **Code → Download ZIP** and extract it. Open the extracted folder (the one containing `package.json`), right-click an empty area and choose **Open in Terminal**. If you don't see that option, open PowerShell and `cd` to the folder.

### 3. Install the app's dependencies

In that folder, run:

```powershell
npm install
```

This puts what the app needs in a `node_modules` folder inside the project. You only need to do it once, and again after updating.

## Launch

Turn on Bluetooth in Windows and switch on the Coyote, then run this in the OpenDGLE folder:

```powershell
npm start
```

The first launch may take a few minutes while Electron downloads; later ones are quick. When the window opens, pick your Coyote from the app's Bluetooth device list. Don't pair it in Windows settings. Keep the PowerShell window open while you use the app, and close the app window to quit.

Other commands:

| Command | What it does |
| --- | --- |
| `npm run sim` | Starts the app with a simulated Coyote and Pawprints, so you can try it without hardware. |
| `npm test` | Runs the automated tests. |

### Use it from another device

Browsers on other devices in the same network, such as a phone or a laptop, can use OpenDGLE while it runs on your computer. This is off until you switch it on:

1. In the app, open **Settings** and find **Network** and **Users**.
2. Under **Users**, add a user with a username and a password. Tick **Admin** if they may raise channel limits and manage users.
3. Switch on **Remote access**. If Windows asks whether to let the app through the firewall, allow it on private networks.
4. On the other device, open the address shown in Settings (such as `https://192.168.1.20:47150/`) and log in.

The browser warns about the certificate the first time, because OpenDGLE makes its own instead of buying one. The connection is still encrypted. To be sure you reached the right computer, compare the certificate's SHA-256 fingerprint with the one in Settings, then continue past the warning.

| Who | Can do |
| --- | --- |
| **Admin** (the app on this computer) | Everything. It has no password, can't be logged in to from another device, and nobody can change or remove it. |
| Users with **Admin** ticked | Everything except changing the Admin account and switching remote access on or off. |
| Other users | Control the device and edit sensations, timelines, Pawprints and rules. They can lower a channel's limit but not raise it, and can't manage users. |

Anyone you give a login can control the device, so only add people you trust. Playback does not stop when a remote browser closes or loses its connection.

### Updating

If you used Git, close the app and run this in the OpenDGLE folder:

```powershell
git pull
npm install
```

If you used the ZIP, download and extract a new one, then run `npm install` in it. Your settings are stored separately, so they are kept either way.

### Troubleshooting

- **`node` or `npm` is not recognized:** open a new PowerShell window. If that doesn't help, reinstall Node.js.
- **"running scripts is disabled on this system":** PowerShell is blocking npm's script. Use `npm.cmd` in place of `npm` (for example `npm.cmd start`), or use Command Prompt.
- **npm can't find `package.json`:** you are in the wrong folder. `cd` to the one that contains `package.json`.
- **"Electron failed to install correctly":** check your internet connection, delete the `node_modules\electron` folder, then run `npm install` and `npm start` again.
- **Another device can't open the address:** check that both are on the same network (not a guest network), and that Windows Firewall allows Electron on the kind of network you are using. If Settings shows several addresses, try each one.
- **The Coyote isn't in the list:** make sure it is switched on and nearby, Bluetooth is on in Windows, and it isn't connected to another app such as the DG-LAB phone app.

## What it does

- Pick the Coyote from a Bluetooth device list. No Windows pairing is needed.
- Two independent channels (A and B), each with its own level and limit, playing a sensation, a timeline, random or live audio.
- 10 preset sensations, plus an editor for custom ones (from scratch or from a preset).
- Timelines: string sensations together (presets and custom, the same one as often as you like), each for a set time. Timelines are saved and loop when they reach the end.
- Random: a channel keeps picking sensations, timelines, or both. A picked sensation plays for a random time in a range you set; a picked timeline plays through once.
- Live audio: whatever the computer is playing becomes the sensation. Loudness sets the pulse intensity and pitch sets the pulse rate, shown live as a spectrum and per channel. Each channel can follow everything or only the lows or the highs (split at 500 Hz). The sound is analysed as it plays and never recorded or stored; capture runs only while a channel is set to live audio.
- Session: hold the level, or auto-ramp by +N up to each channel's limit, either every X seconds or each time the channel's section starts over (the sensation loops, the timeline repeats, or random makes its next pick).
- Pawprints: pair one or more DG-LAB Pawprint buttons (1.1 or 2.0) and connect, name and set them up in the Pawprints section. If you have none, **Disable Pawprints features** in Settings hides the Pawprints and Rules sections.
- Rules: choose what happens when a Pawprint is pressed, pressed twice, held, let go, moved, or tilted out of a position you set. A rule can use several Pawprints, any of which sets it off, and do several things at once: play or stop a channel, change or temporarily boost its level, switch what it plays, skip ahead, start or stop the session, or stop everything. Each rule can have a chance of running.
- Sections of the main page fold away when you click their title, and stay that way next time.
- Remote access: use it from browsers on other devices in your network, with a username and password for each person.
- `Esc` or **STOP ALL** zeroes both channels at once.

## Safety behaviour

- A channel's level can never exceed its limit (set per channel in Settings, and raised only by an admin); the limit is also written to the device as its soft limit.
- Starting a channel eases up to the level (soft start, can be turned off). Going down is immediate.
- If the Bluetooth link drops, playback is stopped and is never resumed automatically.
- Closing the app sets both channels to zero before disconnecting.

- Pawprints have to be enabled in their section before they control anything. They are disabled at launch, and STOP ALL or losing the Coyote disables them again. While disabled they can only stop things, never start or raise them.
- If a Pawprint disconnects, whatever it was holding on is let go.

## Layout

```
src/backend/    Engine, protocol, sensations, timelines, storage, users, HTTP(S) + WebSocket server. Plain Node, no Electron.
src/ui/         The interface. Static files served by the backend; talks to it over one WebSocket.
src/electron/   Thin shell: main window, plus hidden windows that bridge Web Bluetooth (one for the Coyote, one for Pawprints) and the computer's audio to the backend.
```

The Electron window is only a browser pointed at `http://127.0.0.1:47121/`, and the same UI is served to other
devices. There are two listeners:

- **Local:** loopback only, no login, always acts as Admin. It rejects any request whose `Host`/`Origin` is not
  itself. Any browser on this computer that opens it is Admin too.
- **Remote:** only while remote access is on. HTTPS on port 47150 (or the next free one) with a self-signed
  certificate, for private network addresses only, and a login for everything. Rights are checked in the backend
  for every command. Logins last until the app closes, or 7 days.

Settings, users (passwords as salted scrypt hashes), the certificate, custom sensations, timelines, paired Pawprints and their rules are stored in `%APPDATA%\opendgle\data`.

Protocol reference: [dungeonlab-open/dglab-bluetooth-protocol](https://github.com/dungeonlab-open/dglab-bluetooth-protocol) (`coyote/v3`, `paw-prints/v1.1`, `paw-prints/v2`).

## License

Public domain, under the [Unlicense](LICENSE).
