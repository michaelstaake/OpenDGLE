# OpenDGLE

An open desktop controller for the DG-LAB Coyote 3.0 (Bluetooth name `47L121000`).
Windows is the supported platform for now.

The name stands for **Open** source, **DG**-**L**AB, **E**stim.

> **Use at your own risk.** Using this application may involve risk. It comes with no warranty, and no safety is expected or implied.

There are no published releases at this time. OpenDGLE is a rolling release: the latest version is whatever is in the main branch of this Git repository.

## What it's built with

OpenDGLE is a desktop app written in plain JavaScript, HTML and CSS. There is no build step: the code you download is the code that runs.

- **[Node.js](https://nodejs.org/)** runs JavaScript outside a web browser. You install this yourself. It comes with **npm**, the tool that downloads the other pieces and starts the app.
- **[Electron](https://www.electronjs.org/)** turns web pages into a desktop app. It bundles its own copy of Chromium (the engine behind Chrome), which draws the window and handles Bluetooth and computer audio. npm fetches it for you.
- **[ws](https://github.com/websockets/ws)** is a small library that carries messages between the interface and the part that controls the device. npm fetches it for you.

## Prerequisites

- Windows 10 or 11.
- Node.js 22.12 or newer. The current LTS version is a good choice.
- An internet connection for the installation, and about 400 MB of free disk space.
- To control real hardware: a DG-LAB Coyote 3.0, and a computer with Bluetooth Low Energy (built in, or a USB adapter). Pawprint buttons are optional. Without hardware you can still use the [simulator](#launch).
- Git is optional. It makes updating easier, but you can download a ZIP instead.

## Install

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
- **The Coyote isn't in the list:** make sure it is switched on and nearby, Bluetooth is on in Windows, and it isn't connected to another app such as the DG-LAB phone app.

## What it does

- Pick the Coyote from a Bluetooth device list. No Windows pairing is needed.
- Two independent channels (A and B), each with its own level and limit, playing a sensation, a timeline, random or live audio.
- 10 preset sensations, plus an editor for custom ones (from scratch or from a preset).
- Timelines: string sensations together (presets and custom, the same one as often as you like), each for a set time. Timelines are saved and loop when they reach the end.
- Random: a channel keeps picking sensations, timelines, or both. A picked sensation plays for a random time in a range you set; a picked timeline plays through once.
- Live audio: whatever the computer is playing becomes the sensation. Loudness sets the pulse intensity and pitch sets the pulse rate, shown live as a spectrum and per channel. Each channel can follow everything or only the lows or the highs (split at 500 Hz). The sound is analysed as it plays and never recorded or stored; capture runs only while a channel is set to live audio.
- Session timer: hold the level, or auto-ramp by +N up to each channel's limit, either every X seconds or each time the channel's section starts over (the sensation loops, the timeline repeats, or random makes its next pick).
- Pawprints: pair one or more DG-LAB Pawprint buttons (1.1 or 2.0) and choose what each does when it is pressed, pressed twice, held, let go, moved, or tilted out of a position you set. Actions can play or stop a channel, change or temporarily boost its level, switch what it plays, skip ahead, start or stop the session, or stop everything, each with an optional chance.
- Sections of the main page fold away when you click their title, and stay that way next time.
- `Esc` or **STOP ALL** zeroes both channels at once.

## Safety behaviour

- A channel's level can never exceed its limit (set per channel in Settings); the limit is also written to the device as its soft limit.
- Starting a channel eases up to the level (soft start, can be turned off). Going down is immediate.
- If the Bluetooth link drops, playback is stopped and is never resumed automatically.
- Closing the app sets both channels to zero before disconnecting.

- Pawprints have their own on/off switch. It is off at launch, and STOP ALL or losing the Coyote turns it off again. While off they can only stop things, never start or raise them.
- If a Pawprint disconnects, whatever it was holding on is let go.

## Layout

```
src/backend/    Engine, protocol, sensations, timelines, storage, local HTTP + WebSocket server. Plain Node, no Electron.
src/ui/         The interface. Static files served by the backend; talks to it over one WebSocket.
src/electron/   Thin shell: main window, plus hidden windows that bridge Web Bluetooth (one for the Coyote, one for Pawprints) and the computer's audio to the backend.
```

The Electron window is only a browser pointed at `http://127.0.0.1:47121/`, so the same UI can later be
served to other machines. Today the server listens on loopback only and rejects any request whose
`Host`/`Origin` is not itself. LAN access will need authentication and TLS before the bind address is opened up.

Settings, custom sensations, timelines and paired Pawprints are stored in `%APPDATA%\opendgle\data`.

Protocol reference: [dungeonlab-open/dglab-bluetooth-protocol](https://github.com/dungeonlab-open/dglab-bluetooth-protocol) (`coyote/v3`, `paw-prints/v1.1`, `paw-prints/v2`).

## License

Public domain, under the [Unlicense](LICENSE).
