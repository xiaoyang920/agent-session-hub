export function redact(text: string): string {
  return text
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g, '[已隐藏密钥]')
    .replace(/data:image\/[\w+.-]+;base64,[A-Za-z0-9+/=]+/gi, '[图片数据]')
    .replace(/(authorization["']?\s*[:=]\s*["']?(?:Bearer|Basic)\s+)[^\s"',;]+/gi, '$1[已隐藏]')
    .replace(/(Bearer\s+|(?:api[_-]?key|token|password|secret|cookie)["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1[已隐藏]')
    .replace(/\b(?:sk-|ghp_|github_pat_)[\w-]{16,}/g, '[已隐藏]');
}

export function extractCodexContent(content: unknown, summaryOnly: boolean): { text: string; images: string[] } {
  if (typeof content === 'string') return { text: content.trim(), images: [] };
  if (!Array.isArray(content)) return { text: '', images: [] };
  const parts: string[] = [];
  const images: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.text === 'string') {
      const t = rec.text.trim();
      if (t !== '<image>' && t !== '</image>') {
        parts.push(rec.text);
      }
    } else if (rec.type === 'input_image' && typeof rec.image_url === 'string') {
      if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(rec.image_url)) {
        images.push(summaryOnly ? '' : rec.image_url);
      }
    }
  }
  return { text: parts.join('\n').trim(), images };
}

export function isCodexBoilerplate(text: string): boolean {
  const t = text.trim();
  return (
    t.startsWith('<environment_context>') ||
    t.startsWith('# AGENTS.md instructions') ||
    t.startsWith('<permissions instructions>') ||
    t.startsWith('<collaboration_mode>') ||
    t.startsWith('The following is the Codex agent history whose request action you are assessing')
  );
}

export function unwrapAntigravityUserText(raw: string, includeNotices = false): string {
  const match = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  const extracted = match ? match[1] : raw;
  if (!includeNotices && extracted.trimStart().startsWith('【Session Hub · 来自 ')) return '';
  return extracted
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, '')
    .trim();
}

export function unwrapWorkBuddyUserText(raw: string): string {
  const queryMatch = /<user_query>([\s\S]*?)<\/user_query>/i.exec(raw);
  if (queryMatch) {
    return queryMatch[1].trim();
  }
  return raw
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<\/?user_query>/gi, '')
    .trim();
}

export function isMirrorTurn(id: unknown) {
  return typeof id === 'string' && /^48554231-[a-f0-9]{4}-4[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/i.test(id);
}
