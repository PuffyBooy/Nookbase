import { resetLanguageForTests } from './i18n/lang.js';

// M42: the web tests were written against the German UI. They keep running in German;
// tests of the English texts switch with resetLanguageForTests('en') and back.
resetLanguageForTests('de');
