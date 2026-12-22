// The language of the interface: picks it, remembers it, and looks up and formats texts.
// To add a language, see "Languages" in README.md.

import { TRANSLATIONS } from './translations.js';

// In the order of the language menu. The code is a BCP 47 tag: it is the key in translations.js,
// the name of the flag in images/flags/, and the page's `lang`.
export const LANGUAGES = [
  { code: 'en', name: 'English' },
  { code: 'de', name: 'Deutsch' },
  { code: 'es', name: 'Español' },
  { code: 'pl', name: 'Polski' },
  { code: 'zh-Hans', name: '简体中文' },
  { code: 'it', name: 'Italiano' },
  { code: 'ja', name: '日本語' }
];
const FALLBACK = 'en';
const STORAGE_KEY = 'repaint-language';

// The first of the visitor's preferred languages that we have. Regional variants count (de-AT is
// German), other scripts don't: Traditional Chinese (zh-TW, zh-HK) is not Simplified Chinese.
export function pickLanguage(preferred) {
  const otherScripts = new Set();
  for (const tag of preferred) {
    let wanted;
    try { wanted = new Intl.Locale(tag); } catch { continue; } // not a valid tag
    const { language, script } = wanted.maximize();
    // Browsers list zh-TW as "zh-TW, zh"; that plain "zh" doesn't ask for Simplified Chinese.
    if (otherScripts.has(language) && !wanted.script && !wanted.region) continue;
    const match = LANGUAGES.find(({ code }) => {
      const ours = new Intl.Locale(code).maximize();
      return ours.language === language && ours.script === script;
    });
    if (match) return match.code;
    otherScripts.add(language);
  }
  return FALLBACK;
}

function storedLanguage() {
  try {
    const code = localStorage.getItem(STORAGE_KEY);
    return LANGUAGES.some((language) => language.code === code) ? code : null;
  } catch { return null; } // storage can be blocked
}

let current = globalThis.document ? storedLanguage() ?? pickLanguage(navigator.languages) : FALLBACK;
const listeners = [];

export const getLanguage = () => current;
export const onLanguageChange = (listener) => listeners.push(listener);

// A choice made by the visitor: applies right away and on later visits.
export function setLanguage(code) {
  try { localStorage.setItem(STORAGE_KEY, code); } catch { /* it just won't be remembered */ }
  if (code === current) return;
  current = code;
  translatePage();
  for (const listener of listeners) listener();
}

export const formatNumber = (n) => new Intl.NumberFormat(current).format(n);
export const formatPercent = (share) => new Intl.NumberFormat(current, { style: 'percent' }).format(share);

export function t(key, params = {}) {
  return TRANSLATIONS[current][key].replace(/\{(\w+)\}/g, (_, name) => (
    typeof params[name] === 'number' ? formatNumber(params[name]) : params[name]
  ));
}

// Fills in the fixed texts in index.html: data-i18n is the element's text, data-i18n-<attribute>
// an attribute, and data-i18n-params the values for placeholders, as JSON.
const ATTRIBUTES = ['aria-label', 'placeholder'];

export function translatePage() {
  document.documentElement.lang = current;
  document.title = t('title');
  for (const el of document.querySelectorAll('[data-i18n]')) {
    el.textContent = t(el.dataset.i18n, JSON.parse(el.dataset.i18nParams ?? '{}'));
  }
  for (const attribute of ATTRIBUTES) {
    for (const el of document.querySelectorAll(`[data-i18n-${attribute}]`)) {
      el.setAttribute(attribute, t(el.getAttribute(`data-i18n-${attribute}`)));
    }
  }
}
