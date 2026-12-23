# OpenDGLE

An open desktop controller for the DG-LAB Coyote 3.0 (Bluetooth name `47L121000`).
Windows is the supported platform for now.

## Run

```
npm install
npm start
```

`npm run sim` starts the app against a simulated Coyote and Pawprints, for working on the UI without hardware.
`npm test` runs the protocol and engine tests.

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
