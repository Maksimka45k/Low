import { $, h } from './util.js';

// На узких экранах кнопки «файл», «GIF» и «активности» прячутся за одну кнопку «＋»,
// чтобы полю ввода хватало места (см. css: .more-btn). На ПК кнопки остаются на виду.
// Меню не дублирует логику: оно просто нажимает на настоящие (скрытые) кнопки.

const entries = () => [
  ['🖼', 'Фото и видео', document.querySelector('.input-area > [data-act="pickPhoto"]')],
  ['📎', 'Файл', document.querySelector('.input-area > [data-act="pickFile"]')],
  ['GIF', 'GIF', $('gif-btn')],
  ['🎮', 'Активности', $('act-btn')]
].filter(([, , el]) => el && !el.classList.contains('hidden'));

export function initComposerMenu() {
  const btn = $('more-btn');
  const area = $('input-area');
  if (!btn || !area) return;
  let menu = null;

  const close = () => {
    menu?.remove();
    menu = null;
    btn.classList.remove('open');
    btn.setAttribute('aria-expanded', 'false');
  };

  const open = () => {
    const items = entries();
    if (!items.length) return;
    menu = h('div', { class: 'composer-menu', role: 'menu' }, items.map(([icon, label, target]) =>
      h('button', {
        class: 'composer-menu-item', role: 'menuitem', type: 'button',
        onclick: e => {
          e.stopPropagation(); // иначе общий обработчик клика закроет только что открытую панель GIF
          close();
          target.click();
        }
      }, h('span', { class: 'composer-menu-icon', text: icon }), h('span', { text: label }))));
    area.append(menu);
    btn.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
  };

  btn.addEventListener('click', e => {
    e.stopPropagation();
    menu ? close() : open();
  });
  document.addEventListener('click', e => { if (menu && !menu.contains(e.target)) close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
}
