import { defineDict } from '../i18n/dict.js';

/** M42: texts of the shared app components (dialogs, copy block, empty states). */
export const componentsDict = defineDict({
  en: {
    cancel: 'Cancel',
    running: 'Working …',
    done: 'Done',
    copied: 'Copied',
    copyManual: 'Select and copy',
    copy: 'Copy',
    notSetUp: 'not set up',
    toIntegrations: 'Settings → Integrations',
  },
  de: {
    cancel: 'Abbrechen',
    running: 'Läuft …',
    done: 'Fertig',
    copied: 'Kopiert',
    copyManual: 'Markieren und kopieren',
    copy: 'Kopieren',
    notSetUp: 'nicht eingerichtet',
    toIntegrations: 'Einstellungen → Anbindungen',
  },
});
