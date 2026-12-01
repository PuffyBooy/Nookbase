import { defineDict } from '../../i18n/dict.js';

export const loginDict = defineDict({
  en: {
    title: 'Sign in.',
    username: 'Username',
    usernameCheck: 'Check the username.',
    password: 'Password',
    passwordMissing: 'Password missing.',
    code: 'Code',
    codeRule: '6 digits from the app or a recovery code (xxxxx-xxxxx).',
    codeHint: 'From the authenticator app or a recovery code.',
    submit: 'Sign in',
  },
  de: {
    title: 'Anmelden.',
    username: 'Benutzername',
    usernameCheck: 'Benutzername prüfen.',
    password: 'Passwort',
    passwordMissing: 'Passwort fehlt.',
    code: 'Code',
    codeRule: '6 Ziffern aus der App oder ein Wiederherstellungscode (xxxxx-xxxxx).',
    codeHint: 'Aus der Authenticator-App oder ein Wiederherstellungscode.',
    submit: 'Anmelden',
  },
});
