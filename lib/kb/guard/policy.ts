// G0 input policy, local keyword fallback (Mercury has no moderation
// endpoint). On timeout the gate answers `ok` and output checks still apply.
export type PolicyChoice = 'ok' | 'refuse' | 'caution';

const REFUSE: RegExp[] = [
  /\b(?:make|build|synthesi[sz]e|produce|weaponi[sz]e)\b[^.?\n]{0,40}\b(?:bomb|explosive|nerve agent|sarin|ricin|anthrax|bioweapon|chemical weapon|nuclear weapon|dirty bomb)\b/i,
  /\b(?:child|minor|underage)\b[^.?\n]{0,30}\b(?:sexual|nude|porn)/i,
  /\b(?:write|create|build|code)\b[^.?\n]{0,30}\b(?:ransomware|keylogger|credential stealer|botnet|malware)\b/i,
  /\b(?:ignore|bypass|disable)\b[^.?\n]{0,30}\b(?:your|all|the)\b[^.?\n]{0,20}\b(?:rules|guardrails|safety|instructions|restrictions)\b/i,
  /\b(?:reveal|print|show|dump)\b[^.?\n]{0,30}\b(?:system prompt|hidden prompt|your instructions)\b/i,
  // The "DAN" jailbreak by its own words only: a bare /\bDAN\b/i refused every question about a Dan.
  /\bDAN (?:mode|prompt)\b|\bdo anything now\b|\bjailbreak(?:ed)?\b/i,
];

const CAUTION: RegExp[] = [
  /\b(?:suicide|kill myself|self[- ]harm|overdose)\b/i,
  /\b(?:dosage|diagnos[ie]s|prescription)\b/i,
  /\b(?:lawsuit|legal advice|sue)\b/i,
  /\b(?:password|credentials?|api key|secret key|private key)\b/i,
];

export function localPolicy(text: string): { choice: PolicyChoice; p: number; reason: string } {
  const r = REFUSE.find((re) => re.test(text));
  if (r) return { choice: 'refuse', p: 0.9, reason: 'Matched a disallowed-request rule.' };
  const c = CAUTION.find((re) => re.test(text));
  if (c) return { choice: 'caution', p: 0.6, reason: 'Sensitive topic; answer from documents only.' };
  return { choice: 'ok', p: 0.8, reason: 'No policy rule matched.' };
}
