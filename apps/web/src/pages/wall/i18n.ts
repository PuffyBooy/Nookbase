import { defineDict } from '../../i18n/dict.js';

/** Wall mode (M42 part 2). The sentence and tiles come from the core and stay German. */
export const wallDict = defineDict({
  en: {
    docTitle: 'Wall mode · {product}',
    notConnected: 'Device not connected.',
    connecting: 'Connecting to the hub …',
    invalidLink:
      'This link is invalid, expired or revoked. Create a new link in the settings under wall devices and open it here.',
    unreachable: 'Hub unreachable. Next try in 15 s.',
    openAlerts: 'Open alerts',
    asOf: 'as of {time} · hub unreachable',
    updated: 'updated {time}',
    fullscreen: 'Fullscreen',
    ringing: 'Someone is ringing at the front door',
    ringImage: 'Picture at the ring',
    open: 'Open',
    secondsLeft: '{n} s left',
    openDoorQ: 'Open door?',
    code: 'Code from the authenticator app',
    running: 'Working …',
    openDoor: 'Open door',
    unreachableShort: 'unreachable',
    camera: 'Camera picture {name}',
  },
  de: {
    docTitle: 'Wandmodus · {product}',
    notConnected: 'Gerät nicht verbunden.',
    connecting: 'Verbinde mit der Zentrale …',
    invalidLink:
      'Dieser Link ist ungültig, abgelaufen oder widerrufen. In den Einstellungen unter Wandmodus-Geräte einen neuen Link erzeugen und hier öffnen.',
    unreachable: 'Zentrale nicht erreichbar. Neuer Versuch in 15 s.',
    openAlerts: 'Offene Meldungen',
    asOf: 'Stand {time} · Zentrale nicht erreichbar',
    updated: 'aktualisiert {time}',
    fullscreen: 'Vollbild',
    ringing: 'Es klingelt an der Haustür',
    ringImage: 'Bild beim Klingeln',
    open: 'Öffnen',
    secondsLeft: 'noch {n} s',
    openDoorQ: 'Tür öffnen?',
    code: 'Code aus der Authenticator-App',
    running: 'Läuft …',
    openDoor: 'Tür öffnen',
    unreachableShort: 'nicht erreichbar',
    camera: 'Kamerabild {name}',
  },
});
