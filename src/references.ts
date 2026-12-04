import { marked } from 'marked';
import { linkTarget } from './paths';
import { parseEmbeds, resolveEmbed } from './embeds';

interface Entry { path: string; name: string; kind: string }

export function isWithin(path: string, entry: Entry): boolean {
  return path === entry.path || entry.kind === 'folder' && path.startsWith(entry.path + '/');
}

/** Check rendered Markdown targets, not filename mentions or code samples. */
export function referencesEntry(source: string, body: string, entry: Entry, entries: readonly Entry[], renderedHrefs: readonly string[] = []): boolean {
  const refers = (href: string) => {
    const target = linkTarget(source, href);
    return target?.kind === 'local' && target.workspacePath !== null && isWithin(target.workspacePath, entry);
  };
  let found = renderedHrefs.some(refers);
  marked.walkTokens(marked.lexer(body), token => {
    if (token.type === 'link' || token.type === 'image') {
      if (refers(token.href)) found = true;
    } else if (token.type === 'text' && !('tokens' in token)) {
      for (const part of parseEmbeds(token.text)) {
        if (part.embed && isWithin(resolveEmbed(source, part.embed.target, entries), entry)) found = true;
      }
    }
  });
  return found;
}
