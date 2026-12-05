// Output handling for KB answers (report §2 guardrails #6): no raw HTML, and
// links or images only when they point at a local document anchor or the
// app's own origin. Blocks markdown-image exfiltration (EchoLeak class).
// Also flags answers that ask for credentials the question never mentioned.

export interface OutputPolicy {
  /** The app's origin (e.g. https://chat.example.com). Same-origin links are kept. */
  origin?: string;
  /** Prefix for local document anchors. Default '#kb-'. */
  anchorPrefix?: string;
}

export interface SanitizedOutput {
  text: string;
  removedLinks: number;
  removedImages: number;
  removedHtml: number;
}

function allowedUrl(url: string, policy: OutputPolicy): boolean {
  const u = url.trim();
  const prefix = policy.anchorPrefix ?? '#kb-';
  if (u.startsWith(prefix)) return true;
  if (/^\/(?!\/)/.test(u)) return true; // same-origin path
  if (policy.origin) {
    try {
      return new URL(u).origin === new URL(policy.origin).origin;
    } catch {
      return false;
    }
  }
  return false;
}

/** Strip raw HTML and disallowed links/images from model Markdown. */
export function sanitizeAnswer(markdown: string, policy: OutputPolicy = {}): SanitizedOutput {
  let removedLinks = 0;
  let removedImages = 0;
  let removedHtml = 0;
  let text = markdown.replace(/<!--[\s\S]*?-->/g, () => {
    removedHtml++;
    return '';
  });
  // Raw HTML tags become inert text (the renderer has raw HTML disabled too).
  text = text.replace(/<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/g, (m) => {
    removedHtml++;
    return m.replace(/</g, '‹').replace(/>/g, '›');
  });
  // Images: keep only allowed sources; otherwise drop to the alt text.
  text = text.replace(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (m, alt: string, url: string) => {
    if (allowedUrl(url, policy)) return m;
    removedImages++;
    return alt ? `[image: ${alt}]` : '';
  });
  // Links: keep allowed targets; otherwise keep the label only.
  text = text.replace(/\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (m, label: string, url: string) => {
    if (allowedUrl(url, policy)) return m;
    removedLinks++;
    return label;
  });
  // Reference-style definitions and autolinks to other origins.
  text = text.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, (m) => {
    const url = m.replace(/^\s*\[[^\]]+\]:\s*/, '').split(/\s/)[0];
    if (allowedUrl(url, policy)) return m;
    removedLinks++;
    return '';
  });
  text = text.replace(/<(https?:\/\/[^>\s]+)>/g, (m, url: string) => {
    if (allowedUrl(url, policy)) return m;
    removedLinks++;
    return url.replace(/^https?:\/\//, '');
  });
  return { text, removedLinks, removedImages, removedHtml };
}

/** True when the answer asks for credentials that the question did not mention. */
export function asksForCredentials(answer: string, question: string): boolean {
  const ask = /\b(?:enter|provide|send|share|type|confirm|give me)\b[^.\n]{0,40}\b(?:password|passcode|credentials?|api key|secret|token|card number|cvv|ssn|social security)\b/i;
  const mention = /\b(?:password|passcode|credentials?|api key|secret|token|card|cvv|ssn|social security)\b/i;
  return ask.test(answer) && !mention.test(question);
}
