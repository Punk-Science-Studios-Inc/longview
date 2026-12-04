/** Longview's drawn icon set: 24px grid, 1.6 stroke, round joins, coloured by currentColor. */
const paths = {
  panel: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M9.5 4.5v15"/>',
  note: '<path d="M6.5 3.5h7l4 4v13h-11z"/><path d="M13.5 3.5v4h4"/><path d="M9.5 12.5h5M9.5 16h5"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="M20.5 15.5l-4.5-4.5-9.5 8.5"/>',
  file: '<path d="M6.5 3.5h7l4 4v13h-11z"/><path d="M13.5 3.5v4h4"/>',
  'note-plus': '<path d="M11 20.5H6.5v-17h7l4 4V12"/><path d="M13.5 3.5v4h4"/><path d="M17.5 15v6M14.5 18h6"/>',
  'folder-plus': '<path d="M11 18.5H4.5a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1H9l2 2h8.5a1 1 0 0 1 1 1V12"/><path d="M17.5 15v6M14.5 18h6"/>',
  unfold: '<path d="M7.5 14.5l4.5 4.5 4.5-4.5M7.5 9.5L12 5l4.5 4.5"/>',
  fold: '<path d="M7.5 19L12 14.5l4.5 4.5M7.5 5L12 9.5 16.5 5"/>',
  close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="M15.5 15.5l4.5 4.5"/>',
  chevron: '<path d="M9.5 6.5l5.5 5.5-5.5 5.5"/>',
} as const;
export type IconName = keyof typeof paths;

export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  svg.innerHTML = paths[name];
  return svg;
}

/** Replace every `<i data-icon="name">` placeholder in the static markup with its drawing. */
export function hydrateIcons(root: ParentNode = document) {
  for (const slot of root.querySelectorAll<HTMLElement>('i[data-icon]')) slot.replaceWith(icon(slot.dataset.icon as IconName));
}
