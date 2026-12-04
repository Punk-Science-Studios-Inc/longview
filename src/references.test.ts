import { expect, it } from 'vitest';
import { isWithin, referencesEntry } from './references';

const folder = { path: 'Journal', name: 'Journal', kind: 'folder' };
const note = { path: 'Journal/Day one.md', name: 'Day one.md', kind: 'note' };
const image = { path: 'Journal/coast.png', name: 'coast.png', kind: 'image' };
const entries = [folder, note, image];

it('finds links into deleted folders, including encoded paths and reference links', () => {
  expect(referencesEntry('Home.md', '[Day](Journal/Day%20one.md#walk)', folder, entries)).toBe(true);
  expect(referencesEntry('Other/Index.md', '[Day][day]\n\n[day]: ../Journal/Day%20one.md', folder, entries)).toBe(true);
  expect(referencesEntry('Home.md', '[Folder](Journal/)', folder, entries)).toBe(true);
  expect(referencesEntry('Journal2/Index.md', '[Day](../Journal/Day%20one.md)', note, entries)).toBe(true);
});

it('finds ordinary images and name-resolved embeds', () => {
  expect(referencesEntry('Home.md', '![Coast](Journal/coast.png)', folder, entries)).toBe(true);
  expect(referencesEntry('Home.md', '![[coast.png|200]]', folder, entries)).toBe(true);
  expect(referencesEntry('Home.md', '![[coast.png]]', image, entries)).toBe(true);
});

it('ignores filename mentions, code samples, external links and other folders', () => {
  for (const body of ['Journal/Day one.md', '`[Day](Journal/Day%20one.md)`', '```md\n![[coast.png]]\n```', '[Day](https://example.com/Journal/Day%20one.md)', '[Day](Journal2/Day%20one.md)']) {
    expect(referencesEntry('Home.md', body, folder, entries), body).toBe(false);
  }
  expect(isWithin('Journal2/Day one.md', folder)).toBe(false);
  expect(isWithin('Journal/Day one.md/child', note)).toBe(false);
});

it('checks additional targets rendered from HTML, inline paths, and properties', () => {
  expect(referencesEntry('Home.md', '', folder, entries, ['Journal/Day%20one.md#walk'])).toBe(true);
  expect(referencesEntry('Other/Index.md', '', folder, entries, ['../Journal/coast.png'])).toBe(true);
  expect(referencesEntry('Home.md', '', folder, entries, ['https://example.com/Journal/coast.png'])).toBe(false);
  expect(referencesEntry('Home.md', '', folder, entries, ['Journal2/coast.png'])).toBe(false);
});
