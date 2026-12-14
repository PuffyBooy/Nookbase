# Door opener through the intercom app in a virtual Android

Some intercoms have no interface for other software, only an old phone app. Example:
BTicino Classe 100X with firmware 1.x and the app "Door Entry CLASSE100X" (BTicino
switched the third-party API off, Home Assistant cannot reach it). Nookbase can run that
app in a virtual Android on your server and tap its open button for you.

The app keeps working as on a phone: it logs in to the vendor cloud, the hub only taps.
Everything else stays as with every door opener (module "Door"): opening needs the
confirmation and a fresh authenticator code (step-up), one open per 10 seconds, a push
and a history entry for every open, wall devices only within 60 s after a ring, guest
door links with their own rules. Voice, automations, AI and friend links can never open.

## What runs where

- **Redroid** (`deploy/docker-compose.door-android.yml`): Android 11 in a container on
  the same host as the core. ADB is published on `127.0.0.1:5555` only.
- **Core**: speaks ADB itself (no adb binary) and sends only fixed commands: screenshot,
  tap, swipe, a few keys, typed text (printable ASCII, quoted), start the app, install an
  uploaded APK, read the notification list. Settings and requests never reach the shell
  as text. See `apps/core/src/door/android.ts`.
- **Open**: the core reads the screen layout (`uiautomator dump`), finds the button by
  its resource id, description or text, and taps its center. If it is not on screen, the
  core starts the app once and looks again. Up to four buttons are tapped in order (for
  apps that need "live view" first).
- **Ring (optional)**: a new notification of the app counts as a ring (push, wall tile,
  history), checked every 5 seconds. A notification never opens anything.

## Setup

1. On the host, load the binder module and start the container (commands at the top of
   `deploy/docker-compose.door-android.yml`).
2. In Nookbase: module "Door" on, page "Door", settings: switch on "Intercom app in a
   virtual Android". Address `127.0.0.1`, port `5555`, package
   `com.legrandgroup.c100x` for the BTicino app. Save (needs the code).
3. Tile "Virtual Android": "Upload APK / XAPK". A plain APK is installed as is; an
   XAPK or APKS bundle is unpacked in memory, its top-level APKs (base and splits) are
   installed together and `Android/obb/<package>/*.obb` files go to shared storage.
   Everything else in the bundle is ignored; unsafe archives (`..`, absolute paths,
   symlinks, zip bombs, more than 20 APKs) are refused. Get the APK of the exact app version you use on
   your phone (for example exported from your phone with an APK export app). The APK is
   never part of this repository.
4. "Show screen": start the app and log in. Tap on the picture to tap in the app; type
   the password into the text field below (it goes into the focused field, it is never
   stored or logged).
5. Bring up the screen that shows the open button, then "Pick on screen" and tap the
   button. "Use as the only button" (or "Add as next button" for a second step).
   "Find button" checks it. For a "slide to open" control, pick the knob or its track and
   use "Use as slider": the step is stored as `slide:<id>` and the hub drags it slowly to
   the right (also `slide-left:`, `slide-up:`, `slide-down:`).
6. Test "Open door" once while someone watches the door.

## Security notes

- Whoever sees or touches the Android screen can open the door, so every screen route
  needs step-up (like opening), and the screen view closes itself after 10 minutes.
- ADB has no key check in Redroid. That is why the port must stay on loopback. The core
  refuses devices that ask for an ADB key instead of waiting for a prompt.
- The login of the app lives in the container volume `android-data`. Removing the volume
  logs the app out.

## Limits

- Notifications depend on the app keeping its cloud connection in the background. If the
  ring is unreliable, use a Shelly input in Home Assistant as the ring.
- Apps that check for a "real" device (Play Integrity, root checks) may refuse to run.
