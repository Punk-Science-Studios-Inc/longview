import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { markdown } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { localTarget, headingId, linkTarget } from './paths';
import { fileMatches } from './filter';
import { parseEmbeds, resolveEmbed } from './embeds';
import { icon, hydrateIcons } from './icons';
import { isWithin, referencesEntry } from './references';
import { version as appVersion } from '../package.json';
import './style.css';

interface Entry { path: string; name: string; kind: 'folder' | 'note' | 'image' | 'file'; tags: string[]; title: string | null }
interface NoteMetadata { properties: Record<string, unknown>; tags: string[]; error: string | null }
interface ParsedNote { body: string; metadata: NoteMetadata }
interface Folder { name: string; entries: Entry[]; listing_error: string | null }
interface Opened { folder: Folder; file: string | null }
interface SearchHit { path: string; line: number; column: number; length: number; before: string; matched: string; after: string }
interface SearchResults { hits: SearchHit[]; truncated: boolean; skipped: number }
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
let folder: Folder | null = null, path = '', original = '', text = '', editMode = false;
let folderMode = false;
let activeTag = '';
let contextEntry: Entry | null = null, deletingEntry: Entry | null = null;
let treeSelection: Entry | null = null;
let renaming: Entry | null = null;
const trashName = navigator.platform.startsWith('Win') ? 'Recycle Bin' : 'Trash';
let busy = false, saving = false, generation = 0, editTimer: ReturnType<typeof setTimeout>;
let searchVersion = 0, searchRunning = false, searchTimer: ReturnType<typeof setTimeout>;
const editorStates = new Map<string, EditorState>();
const closedFolders = new Set<string>();
/** Image data for the open note, so re-renders while typing skip the disk. Cleared on note load and file changes. */
const imageData = new Map<string, Promise<string>>();
el('version').textContent = `v${appVersion}`;
function readImage(imagePath: string): Promise<string> {
  let data = imageData.get(imagePath);
  if (!data) {
    data = invoke<string>('read_image', { path: imagePath });
    imageData.set(imagePath, data); data.catch(() => imageData.delete(imagePath));
  }
  return data;
}
let afterLeave: (() => Promise<void>) | null = null;
const dirty = () => text !== original;
const native = isTauri();
hydrateIcons();

const editorTheme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'transparent', color: '#332e26', fontSize: '17px' },
  '.cm-scroller': { fontFamily: 'var(--reading)', lineHeight: '1.7', overflow: 'auto', scrollbarWidth: 'thin', scrollbarColor: '#cbbd9f transparent' },
  '.cm-content': { padding: '40px 0 90px', maxWidth: 'calc(66ch + 84px)', margin: '0 auto', width: '100%' },
  '.cm-line': { padding: '0 42px' }, '.cm-gutters': { display: 'none' },
  '.cm-activeLine': { backgroundColor: 'transparent' },
  '.cm-cursor': { borderLeftColor: '#586343' },
  '&.cm-focused': { outline: 'none' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: '#d8d9b9' },
});
// Markdown source in the reading palette: structure through weight and tone, never default blue.
const editorHighlight = HighlightStyle.define([
  { tag: tags.heading, color: 'var(--ink)', fontWeight: '600' },
  { tag: [tags.strong], fontWeight: '650' },
  { tag: [tags.emphasis], fontStyle: 'italic' },
  { tag: [tags.link, tags.url], color: 'var(--accent)' },
  { tag: [tags.processingInstruction, tags.meta, tags.contentSeparator, tags.labelName], color: 'var(--muted)' },
  { tag: [tags.monospace], color: '#544c3f', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '15px' },
  { tag: [tags.quote], color: 'var(--muted)', fontStyle: 'italic' },
  { tag: [tags.strikethrough], textDecoration: 'line-through' },
]);
const extensions = [basicSetup, markdown(), syntaxHighlighting(editorHighlight), EditorView.lineWrapping, editorTheme,
  keymap.of([{ key: 'Mod-s', run: () => { void save(); return true; } }]),
  EditorView.updateListener.of(update => {
    if (!update.docChanged) return;
    text = update.state.sliceDoc(); updateStatus();
    clearTimeout(editTimer); editTimer = setTimeout(() => { void renderNote(); }, 250);
  }),
];
const editor = new EditorView({ state: EditorState.create({ extensions }), parent: el('editor') });
function noteState(contents: string) {
  return EditorState.create({doc: contents, extensions: [...extensions, EditorState.lineSeparator.of(contents.includes('\r\n') ? '\r\n' : '\n')]});
}

/** Turn operating-system error text into a sentence that says what happened and what to do. */
function humanError(message: string) {
  if (/os error [23]\b|No such file|cannot find the (file|path)/i.test(message)) return 'This file or folder no longer exists. It may have been moved or renamed outside Longview. Choose Refresh in Files to update the list.';
  if (/os error (5|13)\b|Permission denied|Access is denied/i.test(message)) return 'Longview does not have permission to use this file or folder. Check its permissions, then try again.';
  if (/os error 32\b|being used by another process/i.test(message)) return 'Another program is using this file. Close it there, then try again.';
  return message;
}
function notice(message: unknown) { el('notice').hidden = false; el('notice').querySelector('span')!.textContent = humanError(String(message)); }
function clearNotice() { el('notice').hidden = true; }
function updateStatus() {
  el<HTMLButtonElement>('save').disabled = !path || !dirty() || saving;
  el('save').hidden = !path || !dirty() && !saving;
  el('breadcrumbs').classList.toggle('dirty', !!path && dirty());
  el('status').textContent = saving ? 'Saving…' : path ? dirty() ? 'Unsaved changes' : 'Saved to disk' : 'Ready when you are.';
  el('words').textContent = path ? `${text.trim().split(/\s+/).filter(Boolean).length} words` : '';
  document.title = `${path ? path.split('/').pop() + (dirty() ? ' •' : '') + ' — ' : ''}Longview`;
  el<HTMLButtonElement>('edit').disabled = !path;
  el<HTMLButtonElement>('read').disabled = !path;
}
async function save(): Promise<boolean> {
  if (!path || !dirty()) return true;
  if (saving) return false;
  saving = true; const savedText = text; updateStatus(); clearNotice();
  try { await invoke('save_note', { path, text: savedText, expected: original }); original = savedText; return true; }
  catch (e) { notice(e); return false; }
  finally { saving = false; updateStatus(); }
}
async function mayLeave(action: () => Promise<void>) {
  if (saving || busy || afterLeave) return;
  if (dirty()) { afterLeave = action; el('unsaved-description').textContent = `${path.split('/').pop()} has unsaved changes.`; el<HTMLDialogElement>('unsaved').showModal(); }
  else await action();
}
function setMode(edit: boolean, hash = '') {
  editMode = edit; el('editor').hidden = !edit || !path; el('preview').hidden = edit || !path;
  el('read').setAttribute('aria-pressed', String(!edit)); el('edit').setAttribute('aria-pressed', String(edit));
  if (edit) { editor.requestMeasure(); editor.focus(); }
  else {
    const activePath = path;
    void renderNote().then(() => { if (hash && path === activePath && !editMode) jumpToHeading(hash); });
  }
}
function togglePane(id: string, control: string, show = el(id).hidden) {
  el(id).hidden = !show; el(control).setAttribute('aria-expanded', String(show));
}

async function applyOpened(opened: Opened) {
  cancelSearch(); el<HTMLDialogElement>('search-dialog').close(); el<HTMLInputElement>('search-input').value = '';
  folder = opened.folder; folderMode = opened.file === null;
  path = ''; text = original = ''; generation++; editorStates.clear(); closedFolders.clear(); clearNotice(); treeSelection = null;
  el<HTMLInputElement>('filter').value = '';
  activeTag = ''; document.querySelector('.workspace')!.classList.remove('tag-filtering');
  document.querySelector('.workspace')!.classList.toggle('folder-mode', folderMode);
  el('tree-heading').textContent = folder.name.toUpperCase();
  el<HTMLButtonElement>('tree-heading').disabled = false;
  renderBreadcrumbs();
  renderTree(); updateStatus(); await renderNote();
  togglePane('files-pane', 'files', folderMode);
  const next = opened.file ?? folder.entries.find(e => e.kind === 'note')?.path;
  if (next) await loadNote(next, '', false);
  else {
    showEmpty('A little room to grow.', 'This folder has no Markdown files yet.', 'new');
  }
  if (folder.listing_error) notice(`Your note is open. Files could not list its surrounding folder. ${folder.listing_error}`);
}
async function chooseTarget(kind: 'file' | 'folder') {
  if (!native) { notice('Run npm run tauri dev to open real folders in the desktop app.'); return; }
  await mayLeave(async () => {
    busy = true;
    try {
      const chosen = await invoke<Opened | null>(kind === 'file' ? 'open_file' : 'open_folder');
      if (!chosen) return;
      await applyOpened(chosen);
    } catch (e) { notice(e); } finally { busy = false; }
  });
}
async function loadNote(next: string, hash = '', remember = true) {
  const token = ++generation; imageData.clear();
  try {
    const contents = await invoke<string>('read_note', { path: next, remember });
    if (token !== generation) return;
    if (path) editorStates.set(path, editor.state);
    path = next; original = contents;
    // A clean cached editor preserves undo/selection only while its disk contents agree.
    const cached = editorStates.get(path);
    editor.setState(cached?.sliceDoc() === contents ? cached : noteState(contents));
    text = editor.state.sliceDoc(); clearNotice();
    renderBreadcrumbs();
    el('empty').hidden = true; setMode(editMode); updateStatus(); renderTree();
    if (!folderMode && !activeTag) togglePane('files-pane', 'files', false);
    await renderNote();
    if (hash) jumpToHeading(hash); else el('preview').scrollTop = 0;
  } catch (e) { notice(e); }
}
function navigate(next: string, hash = '', match?: SearchHit) {
  if (busy || saving) return;
  if (next === path) {
    // An explicit open of the automatically previewed note must replace the saved folder,
    // while retaining any unsaved editor contents.
    void invoke('read_note', { path: next, remember: true }).catch(notice);
    if (hash) setMode(false, hash);
    if (match) revealSearchMatch(match);
    return;
  }
  void mayLeave(async () => {
    busy = true;
    try { await loadNote(next, hash); if (match && path === next) revealSearchMatch(match); }
    finally { busy = false; }
  });
}
function jumpToHeading(hash: string) {
  let id = hash; try { id = decodeURIComponent(hash); } catch { /* literal fragment */ }
  const target = [...el('preview').querySelectorAll('[data-heading-id]')].find(h => h.getAttribute('data-heading-id') === id);
  target?.scrollIntoView({ block: 'start' });
}
function showInExplorer(location: string) {
  void invoke('show_in_explorer', { path: location }).catch(notice);
}
function pathButton(label: string, location: string) {
  const button = document.createElement('button'); button.className = 'path-link';
  button.textContent = label;
  button.title = `Show ${label} in file explorer`;
  button.setAttribute('aria-label', button.title);
  button.onclick = event => { event.preventDefault(); event.stopPropagation(); showInExplorer(location); };
  return button;
}
function renderBreadcrumbs() {
  const crumbs = el('breadcrumbs'); crumbs.replaceChildren();
  if (!folder) { crumbs.textContent = 'Your field notes'; return; }
  crumbs.append(pathButton(folder.name, ''));
  const parts = path ? path.split('/') : [];
  parts.forEach((part, index) => {
    const separator = document.createElement('span'); separator.textContent = '/'; separator.setAttribute('aria-hidden', 'true');
    crumbs.append(separator, pathButton(part, parts.slice(0, index + 1).join('/')));
  });
}
function activateLink(href: string, source: string) {
  const target = linkTarget(source, href);
  if (!target) { notice('This link uses an unsupported address.'); return; }
  if (target.kind === 'external') { void invoke('open_external', { url: target.url }).catch(notice); return; }
  if (target.workspacePath !== null && /\.(md|markdown)$/i.test(target.workspacePath)) {
    navigate(target.workspacePath, target.hash);
  } else showInExplorer(target.path);
}
function bindLink(link: HTMLAnchorElement, href: string, source: string) {
  const activate = (event: MouseEvent) => {
    if (event.type === 'auxclick' && event.button !== 1) return;
    event.preventDefault(); event.stopPropagation(); activateLink(href, source);
  };
  link.onclick = activate; link.onauxclick = activate;
}
function detailLink(label: string, href: string, source: string) {
  const link = document.createElement('a'); link.textContent = label; link.href = href;
  bindLink(link, href, source); return link;
}
function referenceHref(value: string, source: string): string | null {
  if (/^(https?:\/\/|mailto:|tel:|file:)/i.test(value)) return value;
  const href = value.replaceAll('\\', '/').split('/').map(encodeURIComponent).join('/');
  const target = localTarget(source, href);
  if (/^(?:[\/\\]|\.{1,2}[\/\\]|[a-z]:[\/\\])/i.test(value)
      || target && folder?.entries.some(entry => entry.path === target.path)) return href;
  return null;
}
function makeFile(entry: Entry) {
  const row = document.createElement('div'); row.className = 'file-row';
  const button = document.createElement('button'); button.className = `file ${entry.path === path ? 'active' : ''}`;
  const label = document.createElement('span'); label.textContent = entry.name;
  button.append(icon(entry.kind === 'image' ? 'image' : entry.kind === 'note' ? 'note' : 'file'), label); button.title = entry.path;
  if (entry.path === path) button.setAttribute('aria-current', 'page');
  button.onfocus = () => setTreeSelection(entry);
  button.onclick = () => { setTreeSelection(entry); if (entry.kind === 'note') navigate(entry.path); else if (entry.kind === 'image') void inspectImage(entry.path, entry.name); else showInExplorer(entry.path); };
  button.oncontextmenu = event => { event.preventDefault(); setTreeSelection(entry); openFileMenu(entry, button, event.clientX, event.clientY); };
  button.onkeydown = event => {
    if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') { event.preventDefault(); setTreeSelection(entry); openFileMenu(entry, button); }
  };
  row.append(button);
  return row;
}
function setTreeSelection(entry: Entry | null, summary?: HTMLElement) {
  treeSelection = entry;
  document.querySelectorAll('#tree summary.selected').forEach(s => s.classList.remove('selected'));
  if (entry?.kind === 'folder' && summary) summary.classList.add('selected');
}
function tagButton(tag: string, label = `#${tag}`) {
  const button = document.createElement('button'); button.className = 'tag'; button.textContent = label;
  button.setAttribute('aria-label', `Filter files by tag ${tag}`); button.onclick = () => selectTag(tag);
  return button;
}
function selectTag(tag: string) {
  activeTag = tag; document.querySelector('.workspace')!.classList.toggle('tag-filtering', !!tag);
  togglePane('files-pane', 'files', true); renderTree();
}
function renderTagIndex() {
  const active = el('active-tag'); active.hidden = !activeTag; active.replaceChildren();
  if(activeTag) { const clear = document.createElement('button'); clear.className = 'tag selected'; clear.textContent = `#${activeTag} ×`; clear.setAttribute('aria-label', `Clear tag filter ${activeTag}`); clear.onclick = () => selectTag(''); active.append(clear); }
  const counts = new Map<string, number>();
  for(const entry of folder?.entries || []) {
    if(entry.kind !== 'note') continue;
    const parents = new Set<string>();
    for(const tag of entry.tags) { const parts = tag.split('/'); for(let i = 1; i <= parts.length; i++) parents.add(parts.slice(0,i).join('/')); }
    for(const tag of parents) counts.set(tag,(counts.get(tag) || 0) + 1);
  }
  const catalog = el('tags-catalog'); catalog.replaceChildren();
  for(const tag of [...counts.keys()].sort()) {
    catalog.append(tagButton(tag,`#${tag} · ${counts.get(tag)}`));
  }
  el('tags-index').hidden = counts.size === 0;
}
function renderTree() {
  const tree = el('tree'); tree.replaceChildren(); if (!folder) return;
  renderTagIndex();
  const q = el<HTMLInputElement>('filter').value.trim().toLowerCase();
  const leaves = folder.entries.filter(e => e.kind !== 'folder' && fileMatches(e,q,activeTag));
  const visiblePaths = new Set(leaves.map(e => e.path));
  const needed = new Set<string>();
  if (!q && !activeTag) for (const entry of folder.entries) if (entry.kind === 'folder') needed.add(entry.path);
  for (const entry of leaves) { const parts = entry.path.split('/'); parts.pop(); while(parts.length) { needed.add(parts.join('/')); parts.pop(); } }
  const children = new Map<string, Entry[]>();
  const filtering = q !== '' || !!activeTag;
  for(const entry of folder.entries) {
    if(entry.kind === 'folder' ? filtering && !needed.has(entry.path) : !visiblePaths.has(entry.path)) continue;
    const parent = entry.path.split('/').slice(0,-1).join('/');
    const siblings = children.get(parent) || []; siblings.push(entry); children.set(parent,siblings);
  }
  function branch(parent: string, container: HTMLElement) {
    const entries = children.get(parent) || [];
    entries.sort((a,b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.kind !== 'folder') { container.append(makeFile(entry)); continue; }
      const details = document.createElement('details'); details.dataset.path = entry.path; details.open = q !== '' || !!activeTag || !closedFolders.has(entry.path);
      const summary = document.createElement('summary');
      const label = document.createElement('span'); label.textContent = entry.name;
      summary.append(icon('chevron'), label); details.append(summary);
      if (treeSelection?.path === entry.path) summary.classList.add('selected');
      summary.onfocus = () => setTreeSelection(entry, summary);
      summary.onclick = () => setTreeSelection(entry, summary);
      summary.oncontextmenu = event => { event.preventDefault(); setTreeSelection(entry, summary); openFileMenu(entry, summary, event.clientX, event.clientY); };
      summary.onkeydown = event => {
        if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') { event.preventDefault(); setTreeSelection(entry, summary); openFileMenu(entry, summary); }
      };
      details.ontoggle = () => { if (details.open) closedFolders.delete(entry.path); else closedFolders.add(entry.path); };
      branch(entry.path, details); container.append(details);
    }
  }
  branch('', tree);
  if (!tree.childElementCount) tree.textContent = q || activeTag ? 'No matching files. Clear the tag or text filter to see more.' : 'No files in this folder.';
  const total = folder.entries.filter(e => e.kind === 'note').length, shown = leaves.filter(e => e.kind === 'note').length;
  const noun = total === 1 ? 'note' : 'notes';
  el('file-count').textContent = folder.listing_error ? 'Only the open note is listed' : q || activeTag ? `${shown} of ${total} ${noun}` : `${total} ${noun}`;
}

function markdownContent(body: string): string {
  // Keep local file links inert until our click handler sends them to the explorer.
  return DOMPurify.sanitize(marked.parse(body, { async: false }), {
    FORBID_TAGS: ['style', 'script', 'iframe', 'form', 'input', 'button', 'textarea', 'video', 'audio'],
    FORBID_ATTR: ['style', 'id', 'name', 'srcset', 'target'],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|file):|[a-z]:[\\/]|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
  });
}
async function renderNote() {
  const preview = el('preview');
  if (!path) { preview.hidden = true; el('editor').hidden = true; return; }
  const activePath = path, activeText = text;
  const parsed = await invoke<ParsedNote>('parse_note', {text: activeText}).catch(error => { notice(error); return null; });
  if (!parsed || path !== activePath || text !== activeText) return;
  const entry = folder?.entries.find(e => e.path === path);
  const title = typeof parsed.metadata.properties.title === 'string' ? parsed.metadata.properties.title : null;
  if(entry && (JSON.stringify(entry.tags) !== JSON.stringify(parsed.metadata.tags) || entry.title !== title)) {
    entry.tags = parsed.metadata.tags; entry.title = title; renderTree();
  }
  preview.innerHTML = markdownContent(parsed.body);
  for (const code of preview.querySelectorAll('code')) {
    if (code.closest('pre, a')) continue;
    const label = code.textContent || '', href = referenceHref(label, activePath);
    if (href !== null) code.replaceChildren(detailLink(label, href, activePath));
  }
  linkifyEmbeds(preview, activePath);
  if(title && !preview.querySelector('h1')) { const heading = document.createElement('h1'); heading.textContent = title; preview.prepend(heading); }
  const properties = document.createElement('div'); properties.className = 'note-properties';
  for(const key of ['date','status']) {
    const value = parsed.metadata.properties[key];
    if(typeof value === 'string' || typeof value === 'number') { const item = document.createElement('span'); item.textContent = `${key}: ${value}`; properties.append(item); }
  }
  const tags = document.createElement('div'); tags.className = 'note-tags'; parsed.metadata.tags.forEach(tag => tags.append(tagButton(tag))); properties.append(tags);
  if(properties.textContent) { const h1 = preview.querySelector('h1'); if(h1)h1.after(properties); else preview.prepend(properties); }
  if(parsed.metadata.error) { const error = document.createElement('p'); error.className = 'metadata-error'; error.textContent = parsed.metadata.error; preview.prepend(error); }
  el('words').textContent = `${parsed.body.trim().split(/\s+/).filter(Boolean).length} words`;
  const headingCounts = new Map<string, number>();
  preview.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach(h => {
    const base = headingId(h.textContent || ''), count = headingCounts.get(base) || 0;
    const id = count ? `${base}-${count}` : base;
    headingCounts.set(base,count+1); h.id = `note-heading-${id}`; h.setAttribute('data-heading-id', id);
  });
  const links = [...preview.querySelectorAll<HTMLAnchorElement>('a[href]')];
  for (const link of links) {
    const href = link.getAttribute('href')!;
    bindLink(link, href, activePath);
  }
  const images = [...preview.querySelectorAll<HTMLImageElement>('img')];
  renderDetails(links, images, parsed.metadata);
  await Promise.all(images.map(async image => {
    const embed = image.getAttribute('data-embed');
    const src = embed ?? image.getAttribute('src') ?? '';
    if (!embed && /^https:/i.test(src)) {
      image.referrerPolicy = 'no-referrer';
      if (!image.closest('a[href]')) {
        image.tabIndex = 0; image.setAttribute('role', 'link');
        image.onclick = () => activateLink(src, activePath);
        image.onkeydown = event => { if (event.key === 'Enter') activateLink(src, activePath); };
      }
      return;
    }
    const target = embed ? { path: embed, hash: '' } : localTarget(activePath, src);
    image.removeAttribute('src');
    if (!target) { markImageMissing(image, src, 'unsupported path'); return; }
    try {
      const data = await readImage(target.path);
      if (path !== activePath || text !== activeText || !image.isConnected) return;
      image.src = data;
      if (image.closest('a[href]')) return;
      image.tabIndex = 0; image.setAttribute('role','button'); image.title = `Inspect ${target.path}`;
      image.onclick = () => { void inspectImage(target.path, image.alt); };
      image.onkeydown = e => { if(e.key === 'Enter' || e.key === ' ') { e.preventDefault(); image.click(); } };
    } catch { if (path === activePath && text === activeText && image.isConnected) markImageMissing(image, target.path); }
  }));
}
/** Turn Obsidian-style `![[image]]` text left behind by the Markdown parser into img elements. */
function linkifyEmbeds(container: HTMLElement, notePath: string) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (parent.tagName === 'PRE' || parent.tagName === 'CODE') return NodeFilter.FILTER_REJECT;
      }
      return node.nodeValue?.includes('![[') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const parts = parseEmbeds(node.nodeValue || '');
    if (parts.length === 1 && parts[0].text === node.nodeValue) continue;
    const fragment = document.createDocumentFragment();
    for (const part of parts) {
      if (part.embed) {
        const image = document.createElement('img');
        image.alt = part.embed.target;
        image.setAttribute('data-embed', resolveEmbed(notePath, part.embed.target, folder?.entries || []));
        if (part.embed.size) image.setAttribute('width', String(part.embed.size));
        fragment.append(image);
      } else fragment.append(document.createTextNode(part.text!));
    }
    node.replaceWith(fragment);
  }
}
function markImageMissing(image: HTMLImageElement, target: string, reason = 'not found') {
  image.removeAttribute('src');
  image.className = 'image-missing';
  image.alt = `Image ${reason}: ${target}`;
  image.title = image.alt;
}
function renderDetails(links: HTMLAnchorElement[], images: HTMLImageElement[], metadata: NoteMetadata) {
  const box = el('details-content'); box.replaceChildren();
  const source = path;
  const heading = (label: string) => { const h = document.createElement('h3'); h.textContent = label; box.append(h); };
  const section = (label: string, lines: string[]) => {
    heading(label);
    for(const line of lines.length ? lines : ['None on this page.']) { const p = document.createElement('p'); p.textContent = line; box.append(p); }
  };
  heading('FILE'); box.append(pathButton(path, path));
  heading('PROPERTIES');
  const properties = Object.entries(metadata.properties).filter(([key]) => key !== 'tags');
  if (!properties.length) { const p = document.createElement('p'); p.textContent = 'None on this page.'; box.append(p); }
  for (const [key, value] of properties) {
    const label = typeof value === 'string' ? value : JSON.stringify(value), href = referenceHref(label, source);
    const p = document.createElement('p'); p.append(`${key}: `, href === null ? label : detailLink(label, href, source)); box.append(p);
  }
  if(metadata.tags.length) { const h = document.createElement('h3'); h.textContent = 'TAGS'; box.append(h); metadata.tags.forEach(tag => box.append(tagButton(tag))); }
  if(metadata.error) section('FRONTMATTER ERROR', [metadata.error]);
  const linkSection = (label: string, items: {label: string; href: string}[]) => {
    if (!items.length) { section(label, []); return; }
    heading(`${label} · ${items.length}`);
    for (const item of items) {
      const p = document.createElement('p'); p.append(detailLink(item.label, item.href, source)); box.append(p);
    }
  };
  const readable = (href: string) => { try { return decodeURI(href); } catch { return href; } };
  linkSection('IMAGES', images.map(img => {
    const src = img.getAttribute('src') || '';
    return {label: `${img.alt || 'No description'}\n${readable(img.getAttribute('data-embed') ?? src)}`, href: src};
  }));
  linkSection('LINKS', links.map(a => ({label: `${a.textContent}\n${readable(a.getAttribute('href')!)}`, href: a.getAttribute('href')!})));
  const hint = document.createElement('p'); hint.textContent = 'Use Edit to change image descriptions and link destinations.'; hint.className = 'detail-hint'; box.append(hint);
}
async function inspectImage(imagePath: string, description: string) {
  try {
    const data = await readImage(imagePath);
    el<HTMLImageElement>('large-image').src = data; el<HTMLImageElement>('large-image').alt = description;
    el('image-title').textContent = imagePath.split('/').pop()!; el('image-path').replaceChildren(pathButton(imagePath, imagePath));
    el<HTMLDialogElement>('image-dialog').showModal();
  } catch(e) { notice(e); }
}
function focusFileFilter() {
  togglePane('files-pane', 'files', true);
  el<HTMLInputElement>('filter').focus(); el<HTMLInputElement>('filter').select();
}
function revealSearchMatch(hit: SearchHit) {
  setMode(true);
  const doc = editor.state.doc, line = doc.line(Math.min(hit.line, doc.lines));
  let from = line.from + Math.min(hit.column, line.length);
  if (doc.sliceString(from, Math.min(from + hit.length, doc.length)) !== hit.matched) {
    // An external edit may have shifted the result since the search completed.
    from = doc.toString().indexOf(hit.matched);
    if (from < 0) { notice('This note changed since the search. Search again to locate the match.'); return; }
  }
  editor.dispatch({ selection: { anchor: from, head: from + hit.length }, effects: EditorView.scrollIntoView(from, { y: 'center' }) });
  editor.focus();
}
function cancelSearch() {
  clearTimeout(searchTimer); searchVersion++;
  el('search-results').setAttribute('aria-busy', 'false');
}
function scheduleSearch() {
  cancelSearch(); el('search-results').replaceChildren();
  const query = el<HTMLInputElement>('search-input').value.trim();
  el('search-status').textContent = !folder ? 'Open a folder to search your notes.' : !query ? 'Type a word or phrase to search this folder.' : 'Searching…';
  if (!folder || !query) return;
  el('search-results').setAttribute('aria-busy', 'true');
  searchTimer = setTimeout(() => { void searchNotes(); }, 180);
}
async function searchNotes() {
  // Keep at most one scan in flight; edits made during it trigger the newest query next.
  if (searchRunning || !el<HTMLDialogElement>('search-dialog').open || !folder) return;
  const query = el<HTMLInputElement>('search-input').value.trim();
  if (!query) return;
  const version = searchVersion;
  searchRunning = true;
  try {
    const result = await invoke<SearchResults>('search_notes', { query, draft: path && dirty() ? { path, text } : null });
    if (version !== searchVersion) return;
    const box = el('search-results'); box.replaceChildren();
    for (const hit of result.hits) {
      const button = document.createElement('button'); button.className = 'search-result';
      const location = document.createElement('span'); location.className = 'search-location'; location.textContent = `${hit.path} · Line ${hit.line}`;
      const excerpt = document.createElement('span'); excerpt.className = 'search-excerpt';
      const marked = document.createElement('mark'); marked.textContent = hit.matched;
      excerpt.append(hit.before, marked, hit.after); button.append(location, excerpt);
      button.onclick = () => { cancelSearch(); el<HTMLDialogElement>('search-dialog').close(); navigate(hit.path, '', hit); };
      box.append(button);
    }
    const count = result.hits.length, notes = new Set(result.hits.map(hit => hit.path)).size;
    const summary = result.truncated ? `Showing the first ${count} matching lines. Refine your search for more.`
      : count ? `${count} matching ${count === 1 ? 'line' : 'lines'} in ${notes} ${notes === 1 ? 'note' : 'notes'}.` : 'No matching note contents.';
    el('search-status').textContent = summary + (result.skipped ? ` ${result.skipped} ${result.skipped === 1 ? 'file or folder could' : 'files or folders could'} not be searched.` : '');
  } catch (error) {
    if (version === searchVersion) el('search-status').textContent = `Search failed: ${String(error)}`;
  } finally {
    searchRunning = false;
    if (version === searchVersion) el('search-results').setAttribute('aria-busy', 'false');
    else { clearTimeout(searchTimer); void searchNotes(); }
  }
}
function openSearch() {
  el<HTMLDialogElement>('search-dialog').showModal();
  el<HTMLInputElement>('search-input').focus(); el<HTMLInputElement>('search-input').select(); scheduleSearch();
}
el('search-dialog').addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.isComposing) {
    event.preventDefault(); event.stopPropagation();
    cancelSearch(); el<HTMLDialogElement>('search-dialog').close(); return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key) || event.isComposing) return;
  const results = [...el('search-results').querySelectorAll<HTMLButtonElement>('button')];
  const current = results.indexOf(document.activeElement as HTMLButtonElement);
  if (document.activeElement !== el('search-input') && current < 0) return;
  if (event.key === 'Enter') {
    if (current < 0 && results.length) { event.preventDefault(); results[0].click(); }
    return;
  }
  if (!results.length) return;
  event.preventDefault();
  if (event.key === 'ArrowUp' && current === 0) { el('search-input').focus(); return; }
  const next = current < 0 ? event.key === 'ArrowUp' ? results.length - 1 : 0
    : Math.max(0, Math.min(results.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)));
  results[next].focus(); results[next].scrollIntoView({ block: 'nearest' });
});

function closeFileMenu() { el('file-context').hidden = true; contextEntry = null; }
function openFileMenu(entry: Entry, anchor: HTMLElement, x = 0, y = 0) {
  if(busy || saving) return;
  contextEntry = entry; const menu = el('file-context'), bounds = anchor.getBoundingClientRect();
  el('delete-file').hidden = el('rename-file').hidden = entry.kind === 'file';
  menu.hidden = false;
  menu.style.left = `${Math.max(8,Math.min(x || bounds.left,window.innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8,Math.min(y || bounds.bottom,window.innerHeight - menu.offsetHeight - 8))}px`;
  el('show-file').focus();
}
function requestDelete() {
  const entry = contextEntry; closeFileMenu(); if(!entry || entry.kind === 'file' || busy || saving) return;
  deletingEntry = entry;
  let description: string;
  if (entry.kind === 'folder') {
    const inside = folder ? folder.entries.filter(e => e.path.startsWith(entry.path + '/')).length : 0;
    el('delete-title').textContent = `Move folder to ${trashName}?`;
    description = `${entry.path}\n\nEverything inside this folder (${inside} ${inside === 1 ? 'item' : 'items'}) will be moved to the ${trashName}. You can restore it from the ${trashName}.`;
  } else {
    el('delete-title').textContent = `Move ${entry.kind === 'image' ? 'image' : 'note'} to ${trashName}?`;
    description = `${entry.path}\n\nYou can restore it from the ${trashName}.`;
  }
  if (isWithin(path, entry) && dirty()) description += `\nUnsaved changes in ${path} will be discarded.`;
  el('delete-description').textContent = `${description}\n\nChecking links…`;
  el<HTMLButtonElement>('confirm-delete').disabled = true;
  el('confirm-delete').textContent = `Move to ${trashName}`;
  el<HTMLDialogElement>('delete-dialog').showModal(); el('cancel-delete').focus();
  void describeInboundLinks(entry, description);
}
/** Check each surviving note once, including the current unsaved draft. */
async function describeInboundLinks(entry: Entry, description: string) {
  const entries = folder?.entries || [], sources: string[] = [];
  let skipped = 0;
  for (const source of entries.filter(item => item.kind === 'note' && !isWithin(item.path, entry))) {
    if (deletingEntry !== entry || !el<HTMLDialogElement>('delete-dialog').open) return;
    try {
      const contents = source.path === path ? text : await invoke<string>('read_note', { path: source.path, remember: false });
      const parsed = await invoke<ParsedNote>('parse_note', { text: contents });
      const rendered = document.createElement('template'); rendered.innerHTML = markdownContent(parsed.body);
      const hrefs = [...rendered.content.querySelectorAll('a[href], img[src]')].map(node => node.getAttribute(node.tagName === 'A' ? 'href' : 'src')!);
      for (const code of rendered.content.querySelectorAll('code')) {
        if (code.closest('pre, a')) continue;
        const href = referenceHref(code.textContent || '', source.path);
        if (href !== null) hrefs.push(href);
      }
      for (const [key, value] of Object.entries(parsed.metadata.properties)) {
        if (key === 'tags') continue;
        const href = referenceHref(typeof value === 'string' ? value : JSON.stringify(value), source.path);
        if (href !== null) hrefs.push(href);
      }
      if (referencesEntry(source.path, parsed.body, entry, entries, hrefs)) sources.push(source.path);
    } catch { skipped++; }
  }
  if (deletingEntry !== entry || !el<HTMLDialogElement>('delete-dialog').open) return;
  el('delete-description').textContent = description
    + (folder?.listing_error ? '\n\nOther notes could not be checked for links because the folder listing is unavailable.' : '')
    + (sources.length ? `\n\nLinks will break in ${sources.length} ${sources.length === 1 ? 'note' : 'notes'}: ${sources.join(', ')}.` : '')
    + (skipped ? `\n\nCould not check links in ${skipped} ${skipped === 1 ? 'note' : 'notes'}.` : '');
  el<HTMLButtonElement>('confirm-delete').disabled = false;
}
async function deleteEntry(entry: Entry) {
  if(!entry || busy || saving) return;
  busy = true; el<HTMLButtonElement>('confirm-delete').disabled = true;
  try {
    const warning = await invoke<string | null>('delete_entry', {path: entry.path});
    generation++; imageData.clear();
    if(folder) folder.entries = folder.entries.filter(item => item.path !== entry.path && !item.path.startsWith(entry.path + '/'));
    for (const key of [...editorStates.keys()]) if (key === entry.path || key.startsWith(entry.path + '/')) editorStates.delete(key);
    for (const closed of [...closedFolders]) if (closed === entry.path || closed.startsWith(entry.path + '/')) closedFolders.delete(closed);
    if (treeSelection && (treeSelection.path === entry.path || treeSelection.path.startsWith(entry.path + '/'))) treeSelection = null;
    if(entry.path === path || path.startsWith(entry.path + '/')) {
      clearTimeout(editTimer);
      path = ''; text = original = ''; editor.setState(noteState(''));
      el('preview').replaceChildren(); el('details-content').replaceChildren(); el('preview').hidden = el('editor').hidden = true;
      showEmpty(`${entry.kind === 'folder' ? 'Folder' : 'Note'} moved to ${trashName}.`, 'Choose another note from Files.', 'files');
      renderBreadcrumbs();
      togglePane('files-pane','files',true); updateStatus();
    }
    renderTree(); el<HTMLDialogElement>('delete-dialog').close(); deletingEntry = null;
    el('status').textContent = `Moved ${entry.name} to ${trashName}`;
    clearNotice(); if(warning) notice(warning);
  } catch(error) { notice(error); el<HTMLDialogElement>('delete-dialog').close(); }
  finally { busy = false; el<HTMLButtonElement>('confirm-delete').disabled = false; }
}

function currentTargetFolder(): string {
  if (treeSelection) return treeSelection.kind === 'folder' ? treeSelection.path : treeSelection.path.split('/').slice(0, -1).join('/');
  if (path) return path.split('/').slice(0, -1).join('/');
  return '';
}
function nameProblem(raw: string): string | null {
  return /[/\\]/.test(raw) || raw.startsWith('.') ? 'The name cannot contain slashes or start with a dot.' : null;
}
/** Name a new note or folder in place in the tree, as VS Code does: Enter creates, Escape cancels. */
function startNew(kind: 'file' | 'folder') {
  if (!native) { notice('Run npm run tauri dev to create items in the desktop app.'); return; }
  if (!folder) { notice('Open a folder first.'); return; }
  if (busy || saving) return;
  const open = el('tree').querySelector<HTMLInputElement>('.new-entry input'); if (open) { open.focus(); return; }
  const target = currentTargetFolder(), root = folder, returnFocus = document.activeElement as HTMLElement | null;
  // Filters could hide the target folder and the new item, so show the whole tree.
  el<HTMLInputElement>('filter').value = '';
  activeTag = ''; document.querySelector('.workspace')!.classList.remove('tag-filtering');
  const parts = target ? target.split('/') : [];
  parts.forEach((_, i) => closedFolders.delete(parts.slice(0, i + 1).join('/')));
  togglePane('files-pane', 'files', true); renderTree();

  const container = target ? el('tree').querySelector<HTMLElement>(`details[data-path="${CSS.escape(target)}"]`) : el('tree');
  if (!container) return;
  if (!target && !container.childElementCount) container.replaceChildren(); // drop the "No files" message
  const row = document.createElement('div'); row.className = 'new-entry';
  const input = document.createElement('input');
  input.setAttribute('aria-label', kind === 'file' ? 'New note name' : 'New folder name');
  input.placeholder = kind === 'file' ? 'Note name' : 'Folder name';
  input.autocomplete = 'off'; input.spellcheck = false; input.maxLength = 120;
  const error = document.createElement('small'); error.className = 'new-entry-error'; error.setAttribute('role', 'alert');
  const field = document.createElement('div'); field.className = 'new-entry-field';
  field.append(icon(kind === 'file' ? 'note' : 'chevron'), input);
  row.append(field, error);
  // New folders lead their folder; new notes go first after the subfolders, where they will sort.
  const firstFile = kind === 'file' ? container.querySelector(':scope > .file-row') : container.querySelector(':scope > details, :scope > .file-row');
  container.insertBefore(row, firstFile);
  input.focus(); row.scrollIntoView({ block: 'nearest' });

  const finalName = () => {
    const raw = input.value.trim();
    return kind === 'file' && !/\.[^./\\]+$/.test(raw) ? `${raw}.md` : raw;
  };
  const problem = () => {
    const raw = input.value.trim(), name = finalName();
    if (!raw) return null;
    if (nameProblem(raw)) return nameProblem(raw);
    if (kind === 'file' && !/\.(md|markdown)$/i.test(name)) return 'Only Markdown files (.md or .markdown) can be created.';
    const rel = (target ? `${target}/${name}` : name).toLowerCase();
    if (root.entries.some(e => e.path.toLowerCase() === rel)) return `${name} already exists here. Choose another name.`;
    return null;
  };
  const show = (message: string | null) => { error.textContent = message ?? ''; input.setAttribute('aria-invalid', String(!!message)); };
  let done = false;
  const cancel = (restoreFocus = false) => { if (done) return; done = true; row.remove(); renderTree(); if (restoreFocus) returnFocus?.focus(); };
  const create = async () => {
    if (done) return;
    if (!input.value.trim()) { cancel(); return; }
    const message = problem(); if (message) { show(message); return; }
    const name = finalName(), rel = target ? `${target}/${name}` : name;
    done = true; input.readOnly = true; busy = true;
    try {
      await invoke(kind === 'file' ? 'create_file' : 'create_folder', { path: rel });
      imageData.clear(); folder = await invoke<Folder>('list_files');
      const created = folder.entries.find(e => e.path === rel) ?? null;
      setTreeSelection(created); renderTree();
      el('status').textContent = `Created ${name}`; clearNotice();
      if (kind === 'folder') { el('tree').querySelector<HTMLElement>(`details[data-path="${CSS.escape(rel)}"] > summary`)?.focus(); return; }
      busy = false;
      await mayLeave(async () => { busy = true; try { await loadNote(rel); setMode(true); } finally { busy = false; } });
    } catch (e) {
      done = false; input.readOnly = false; show(humanError(String(e))); input.focus();
    } finally { busy = false; }
  };
  input.oninput = () => show(problem());
  input.onkeydown = event => {
    if (event.key === 'Enter') { event.preventDefault(); void create(); }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel(true); }
  };
  input.onblur = () => { if (!input.readOnly) { if (problem()) cancel(); else void create(); } };
}
function requestRename() {
  const entry = contextEntry; closeFileMenu(); if (!entry || entry.kind === 'file' || busy || saving) return;
  renaming = entry;
  el('new-title').textContent = `Rename ${entry.kind === 'folder' ? 'folder' : entry.kind === 'image' ? 'image' : 'note'}`;
  el('new-description').textContent = `${entry.path}\nLinks to it in other notes are not updated.`;
  const input = el<HTMLInputElement>('new-name'); input.value = entry.name; input.placeholder = 'Name…';
  el('confirm-new').textContent = 'Rename';
  el('new-error').textContent = '';
  el<HTMLDialogElement>('new-dialog').showModal();
  // Select the name without its extension, as file managers do.
  const dot = entry.kind === 'folder' ? -1 : entry.name.lastIndexOf('.');
  input.focus(); input.setSelectionRange(0, dot > 0 ? dot : entry.name.length);
}
/** Move every piece of state keyed by a path from one prefix to another after a rename. */
function movePaths(from: string, to: string) {
  const moved = (key: string) => key === from ? to : key.startsWith(from + '/') ? to + key.slice(from.length) : null;
  for (const [key, state] of [...editorStates]) { const next = moved(key); if (next) { editorStates.delete(key); editorStates.set(next, state); } }
  for (const key of [...closedFolders]) { const next = moved(key); if (next) { closedFolders.delete(key); closedFolders.add(next); } }
  treeSelection = null;
  const current = moved(path); if (current) path = current;
}
async function confirmRename(entry: Entry, raw: string, fail: (message: string) => void) {
  let name = raw;
  const extension = entry.kind === 'folder' ? '' : entry.name.match(/\.[^.]+$/)?.[0] ?? '';
  if (extension && !/\.[^./\\]+$/.test(name)) name += extension;
  if (name === entry.name) { el<HTMLDialogElement>('new-dialog').close(); return; }
  if (busy || saving) return;
  busy = true;
  try {
    const renamed = await invoke<{ path: string; warning: string | null }>('rename_entry', { path: entry.path, name });
    el<HTMLDialogElement>('new-dialog').close(); renaming = null;
    movePaths(entry.path, renamed.path);
    imageData.clear(); folder = await invoke<Folder>('list_files');
    renderTree(); renderBreadcrumbs(); updateStatus();
    await renderNote();
    el('status').textContent = `Renamed ${entry.name} to ${name}`;
    clearNotice(); if (renamed.warning) notice(renamed.warning);
  } catch (e) { fail(humanError(String(e))); }
  finally { busy = false; }
}
async function confirmNew() {
  const raw = el<HTMLInputElement>('new-name').value.trim();
  const fail = (message: string) => { el('new-error').textContent = message; };
  if (!raw) { fail('Type a name.'); return; }
  const problem = nameProblem(raw); if (problem) { fail(problem); return; }
  if (renaming) await confirmRename(renaming, raw, fail);
}

let emptyAction: 'open' | 'files' | 'new' = 'open';
/** Show the empty state with the one action that makes sense for it. */
function showEmpty(heading: string, message: string, action: typeof emptyAction) {
  emptyAction = action; el('empty').hidden = false;
  el('empty').querySelector('h1')!.textContent = heading;
  el('empty').querySelector('p')!.textContent = message;
  el('empty-open').textContent = action === 'files' ? 'Show files' : action === 'new' ? 'New note' : 'Open a folder';
}
el('empty-open').onclick = () => {
  if (emptyAction === 'files') focusFileFilter(); else if (emptyAction === 'new') startNew('file'); else void chooseTarget('folder');
};
el('open-folder').onclick = () => { void chooseTarget('folder'); };
el('open-file').onclick = () => { void chooseTarget('file'); };
el('tree-heading').onclick = () => { if (folder) showInExplorer(''); };
el('files').onclick = () => { togglePane('files-pane','files'); if(!el('files-pane').hidden)el('filter').focus(); };
// Overlay panes close when the dimmed document behind them is clicked.
document.querySelector('.document')!.addEventListener('pointerdown', event => {
  if (event.target !== event.currentTarget) return;
  const workspace = document.querySelector('.workspace')!;
  if (!el('files-pane').hidden && !workspace.matches('.folder-mode, .tag-filtering')) togglePane('files-pane', 'files', false);
  if (!el('details-pane').hidden && window.matchMedia('(max-width: 900px)').matches) togglePane('details-pane', 'details', false);
});
el('close-files').onclick = () => { togglePane('files-pane','files',false); el('files').focus(); };
el('details').onclick = () => togglePane('details-pane','details');
el('close-details').onclick = () => { togglePane('details-pane','details',false); el('details').focus(); };
el('read').onclick = () => setMode(false); el('edit').onclick = () => setMode(true);
el('save').onclick = () => { void save(); }; el('filter').oninput = renderTree;
/** Rows a keyboard user can reach in the tree: folder summaries and files not hidden inside a closed folder. */
function treeRows() {
  return [...el('tree').querySelectorAll<HTMLElement>('summary, button.file')].filter(row => {
    // A folder's own summary stays visible when it is closed; only its ancestors matter.
    let folder = (row.tagName === 'SUMMARY' ? row.parentElement!.parentElement : row)?.closest('details');
    for (; folder; folder = folder.parentElement?.closest('details')) if (!folder.open) return false;
    return true;
  });
}
el('filter').addEventListener('keydown', event => {
  if (event.key === 'ArrowDown') { event.preventDefault(); treeRows()[0]?.focus(); }
  else if (event.key === 'Enter') {
    event.preventDefault();
    const first = treeRows().find(row => row.matches('button.file'));
    first?.click();
  }
});
el('tree').addEventListener('keydown', event => {
  const row = event.target as HTMLElement;
  if (!row.matches('summary, button.file')) return;
  const rows = treeRows(), index = rows.indexOf(row), details = row.tagName === 'SUMMARY' ? row.parentElement as HTMLDetailsElement : null;
  let next: HTMLElement | undefined;
  if (event.key === 'ArrowDown') next = rows[index + 1];
  else if (event.key === 'ArrowUp') next = index > 0 ? rows[index - 1] : el('filter');
  else if (event.key === 'Home') next = rows[0];
  else if (event.key === 'End') next = rows[rows.length - 1];
  else if (event.key === 'ArrowRight' && details && !details.open) { details.open = true; }
  else if (event.key === 'ArrowRight' && details) next = rows[index + 1];
  else if (event.key === 'ArrowLeft' && details?.open) { details.open = false; }
  else if (event.key === 'ArrowLeft') next = (details ?? row).parentElement?.closest('details')?.querySelector(':scope > summary') ?? undefined;
  else return;
  event.preventDefault(); next?.focus();
});
el('search').onclick = openSearch; el('search-input').oninput = scheduleSearch;
el('close-search').onclick = () => { cancelSearch(); el<HTMLDialogElement>('search-dialog').close(); };
el<HTMLDialogElement>('search-dialog').oncancel = cancelSearch;
el('close-image').onclick = () => el<HTMLDialogElement>('image-dialog').close();
el('dismiss-notice').onclick = clearNotice;
el('delete-file').onclick = requestDelete;
el('show-file').onclick = () => { const entry = contextEntry; closeFileMenu(); if (entry) showInExplorer(entry.path); };
el('rename-file').onclick = requestRename;
el('confirm-delete').onclick = () => { if (deletingEntry) void deleteEntry(deletingEntry); };
el('new-file').onclick = () => startNew('file');
// Clicking empty space below the tree targets the top folder, as in VS Code.
el('tree').addEventListener('pointerdown', event => {
  if (event.target === event.currentTarget && folder) setTreeSelection({ path: '', name: folder.name, kind: 'folder', tags: [], title: null });
});
el('new-folder').onclick = () => startNew('folder');
el('expand-all').onclick = () => { closedFolders.clear(); renderTree(); };
el('collapse-all').onclick = () => { for (const entry of folder?.entries || []) if (entry.kind === 'folder') closedFolders.add(entry.path); renderTree(); };
el('cancel-new').onclick = () => el<HTMLDialogElement>('new-dialog').close();
el('confirm-new').onclick = () => { void confirmNew(); };
el('new-name').addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); el('confirm-new').click(); }
});
el('cancel-delete').onclick = () => { deletingEntry = null; el<HTMLDialogElement>('delete-dialog').close(); };
el<HTMLDialogElement>('delete-dialog').oncancel = () => { deletingEntry = null; };
document.addEventListener('pointerdown', event => { if(!el('file-context').contains(event.target as Node)) closeFileMenu(); });
el('refresh').onclick = async () => { if(!folder || busy) return; busy = true; try { imageData.clear(); folder = await invoke<Folder>('list_files'); renderTree(); } catch(e) { notice(e); } finally { busy = false; } };
el('cancel-leave').onclick = () => { afterLeave = null; el<HTMLDialogElement>('unsaved').close(); };
el<HTMLDialogElement>('unsaved').oncancel = () => { afterLeave = null; };
async function finishLeave(keep: boolean) {
  const action = afterLeave; afterLeave = null; el<HTMLDialogElement>('unsaved').close();
  if (keep && !await save()) return;
  if (!keep) { editorStates.delete(path); text = original; editor.setState(noteState(original)); updateStatus(); void renderNote(); }
  if(action) await action();
}
el('save-leave').onclick = () => { void finishLeave(true); };
el('discard-leave').onclick = () => { void finishLeave(false); };
document.addEventListener('keydown', e => {
  if(e.key === 'Escape' && !el('file-context').hidden) { closeFileMenu(); e.preventDefault(); return; }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
    e.preventDefault(); if (!document.querySelector('dialog[open]')) openSearch(); return;
  }
  if (e.key === 'F1' || (e.ctrlKey || e.metaKey) && e.key === '/') { e.preventDefault(); openShortcuts(); return; }
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'e') {
    e.preventDefault(); if (path && !document.querySelector('dialog[open]')) setMode(!editMode); return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'n') {
    e.preventDefault(); if (!document.querySelector('dialog[open]')) startNew('file'); return;
  }
  if ((e.ctrlKey || e.metaKey) && ['s','o','k'].includes(e.key.toLowerCase())) {
    e.preventDefault(); if(document.querySelector('dialog[open]'))return;
    if(e.key.toLowerCase()==='s')void save(); else if(e.key.toLowerCase()==='o')void chooseTarget(e.shiftKey ? 'folder' : 'file'); else focusFileFilter();
  }
  if(e.key==='Escape' && !document.querySelector('dialog[open]')) { togglePane('files-pane','files',false); togglePane('details-pane','details',false); }
});
const shortcutModifier = /Mac|iPhone|iPad/.test(navigator.platform) ? 'Cmd' : 'Ctrl';
el('search').title = `Search notes (${shortcutModifier}+Shift+F)`;
el('search').querySelector('kbd')!.textContent = `${shortcutModifier} Shift F`;
el('files').title = `Filter files (${shortcutModifier}+K)`;
el('filter').title = `Filter filenames, titles, and tags (${shortcutModifier}+K). Enter opens the first note.`;
el('read').title = el('edit').title = `Switch Read and Edit (${shortcutModifier}+E)`;
el('open-file').title = `Open file (${shortcutModifier}+O)`;
el('open-folder').title = `Open folder (${shortcutModifier}+Shift+O)`;
el('save').title = `Save (${shortcutModifier}+S)`;
el('new-file').title = `New note in the selected folder (${shortcutModifier}+N)`;
el('new-folder').title = 'New folder in the selected folder';
const shortcuts: [string[], string][] = [
  [[shortcutModifier, 'O'], 'Open a file'],
  [[shortcutModifier, 'Shift', 'O'], 'Open a folder'],
  [[shortcutModifier, 'N'], 'New note in the selected folder'],
  [[shortcutModifier, 'S'], 'Save the note'],
  [[shortcutModifier, 'E'], 'Switch between Read and Edit'],
  [[shortcutModifier, 'K'], 'Filter files; Enter opens the first match'],
  [[shortcutModifier, 'Shift', 'F'], 'Search note contents'],
  [['↑', '↓'], 'Move through the file tree'],
  [['→', '←'], 'Open or close a folder in the tree'],
  [['Shift', 'F10'], 'File actions for the selected row'],
  [['Esc'], 'Close panes and dialogs'],
  [['F1'], 'Show these shortcuts'],
];
el('shortcuts-list').replaceChildren(...shortcuts.flatMap(([keys, action]) => {
  const term = document.createElement('dt'); term.append(...keys.map(key => { const k = document.createElement('kbd'); k.textContent = key; return k; }));
  const description = document.createElement('dd'); description.textContent = action;
  return [term, description];
}));
function openShortcuts() { if (!document.querySelector('dialog[open]')) { el<HTMLDialogElement>('shortcuts-dialog').showModal(); el('close-shortcuts').focus(); } }
el('shortcuts').onclick = openShortcuts;
el('close-shortcuts').onclick = () => el<HTMLDialogElement>('shortcuts-dialog').close();
if(native) {
  void getCurrentWindow().onCloseRequested(async e => {
    if(dirty() || saving || busy) { e.preventDefault(); if(!saving && !busy) await mayLeave(async () => { await getCurrentWindow().destroy(); }); }
  });
}
updateStatus();
async function restoreStartup() {
  if (!native) return;
  busy = true;
  try { const opened = await invoke<Opened | null>('startup'); if(opened) await applyOpened(opened); }
  catch(e) { notice(e); }
  finally { busy = false; }
}
void restoreStartup();
