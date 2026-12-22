// The language menu: a button that opens a list of flags and names. A native <select> can't show
// images. Focus stays on the button, which announces the highlighted option (the "select-only
// combobox" pattern from the ARIA Authoring Practices Guide).

import { LANGUAGES, getLanguage, onLanguageChange, setLanguage, t } from './i18n.js';

let count = 0;

export function createLanguageMenu(container) {
  const id = `language-menu-${++count}`;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-secondary language-button';
  button.setAttribute('role', 'combobox');
  button.setAttribute('aria-haspopup', 'listbox');
  button.setAttribute('aria-controls', id);

  const list = document.createElement('ul');
  list.id = id;
  list.className = 'language-list hidden';
  list.setAttribute('role', 'listbox');

  const options = LANGUAGES.map((language, i) => {
    const option = document.createElement('li');
    option.id = `${id}-${language.code}`;
    option.className = 'language-option';
    option.setAttribute('role', 'option');
    option.append(...flagAndName(language));
    option.addEventListener('click', () => choose(i));
    option.addEventListener('pointermove', () => highlight(i));
    list.append(option);
    return option;
  });
  container.append(button, list);

  let highlighted = 0;
  const isOpen = () => !list.classList.contains('hidden');
  const selected = () => LANGUAGES.findIndex(({ code }) => code === getLanguage());

  function highlight(i) {
    highlighted = i;
    options.forEach((option, k) => option.classList.toggle('highlighted', k === i));
    button.setAttribute('aria-activedescendant', options[i].id);
    options[i].scrollIntoView({ block: 'nearest' });
  }

  function toggle(open) {
    list.classList.toggle('hidden', !open);
    button.setAttribute('aria-expanded', open);
    if (open) highlight(selected()); else button.removeAttribute('aria-activedescendant');
  }

  function choose(i) {
    toggle(false);
    setLanguage(LANGUAGES[i].code);
  }

  function update() {
    button.setAttribute('aria-label', t('language'));
    list.setAttribute('aria-label', t('language'));
    button.replaceChildren(...flagAndName(LANGUAGES[selected()]));
    options.forEach((option, i) => option.setAttribute('aria-selected', i === selected()));
  }

  button.addEventListener('click', () => {
    button.focus(); // Safari doesn't do this by itself
    toggle(!isOpen());
  });
  button.addEventListener('blur', () => toggle(false));
  list.addEventListener('pointerdown', (e) => e.preventDefault()); // keeps the focus on the button
  button.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const last = LANGUAGES.length - 1;
    const byLetter = e.key.length === 1 && e.key !== ' ' ? nextStartingWith(e.key) : -1;
    if (!isOpen()) {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '].includes(e.key) && byLetter < 0) return;
      toggle(true);
      if (e.key === 'Home') highlight(0);
      if (e.key === 'End') highlight(last);
      if (byLetter >= 0) highlight(byLetter);
    } else if (e.key === 'ArrowDown') highlight(Math.min(last, highlighted + 1));
    else if (e.key === 'ArrowUp') highlight(Math.max(0, highlighted - 1));
    else if (e.key === 'Home') highlight(0);
    else if (e.key === 'End') highlight(last);
    else if (e.key === 'Enter' || e.key === ' ') choose(highlighted);
    else if (e.key === 'Escape') toggle(false); // and not the dialog around it
    else if (byLetter >= 0) highlight(byLetter);
    else return;
    e.preventDefault();
  });

  // Firefox would otherwise click the button when Space is released, opening the list again.
  button.addEventListener('keyup', (e) => { if (e.key === ' ') e.preventDefault(); });

  function nextStartingWith(letter) {
    const from = isOpen() ? highlighted : selected();
    for (let k = 1; k <= LANGUAGES.length; k++) {
      const i = (from + k) % LANGUAGES.length;
      if (LANGUAGES[i].name.toLowerCase().startsWith(letter.toLowerCase())) return i;
    }
    return -1;
  }

  toggle(false);
  update();
  onLanguageChange(update);
}

function flagAndName({ code, name }) {
  const flag = document.createElement('img');
  flag.className = 'flag';
  flag.src = `images/flags/${code}.svg`;
  flag.alt = '';
  const text = document.createElement('span');
  text.className = 'language-name';
  text.lang = code;
  text.textContent = name;
  return [flag, text];
}
