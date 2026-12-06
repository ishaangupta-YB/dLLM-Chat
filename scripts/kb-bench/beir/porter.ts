// Porter (1980) stemmer, the algorithm behind Lucene's PorterStemFilter and
// Elasticsearch's `english` analyzer (what BEIR's BM25 baseline used). Used
// only by the tokeniser ablation; not part of the KB.
const isCons = (w: string, i: number): boolean => {
  const c = w[i];
  if ('aeiou'.includes(c)) return false;
  if (c === 'y') return i === 0 ? true : !isCons(w, i - 1);
  return true;
};
/** m(): number of VC sequences in w[0..j]. */
function measure(w: string, j: number): number {
  let n = 0;
  let i = 0;
  for (;;) {
    if (i > j) return n;
    if (!isCons(w, i)) break;
    i++;
  }
  i++;
  for (;;) {
    for (;;) {
      if (i > j) return n;
      if (isCons(w, i)) break;
      i++;
    }
    i++;
    n++;
    for (;;) {
      if (i > j) return n;
      if (!isCons(w, i)) break;
      i++;
    }
    i++;
  }
}
const vowelIn = (w: string, j: number) => {
  for (let i = 0; i <= j; i++) if (!isCons(w, i)) return true;
  return false;
};
const doubleC = (w: string, j: number) => j >= 1 && w[j] === w[j - 1] && isCons(w, j);
const cvc = (w: string, i: number) => {
  if (i < 2 || !isCons(w, i) || isCons(w, i - 1) || !isCons(w, i - 2)) return false;
  return !'wxy'.includes(w[i]);
};

export function porterStem(word: string): string {
  if (word.length <= 2) return word;
  let w = word;
  // Step 1a
  if (w.endsWith('sses')) w = w.slice(0, -2);
  else if (w.endsWith('ies')) w = w.slice(0, -2);
  else if (!w.endsWith('ss') && w.endsWith('s')) w = w.slice(0, -1);
  // Step 1b
  let step1bExtra = false;
  if (w.endsWith('eed')) {
    if (measure(w, w.length - 4) > 0) w = w.slice(0, -1);
  } else if (w.endsWith('ed') && vowelIn(w, w.length - 3)) {
    w = w.slice(0, -2);
    step1bExtra = true;
  } else if (w.endsWith('ing') && vowelIn(w, w.length - 4)) {
    w = w.slice(0, -3);
    step1bExtra = true;
  }
  if (step1bExtra) {
    if (w.endsWith('at') || w.endsWith('bl') || w.endsWith('iz')) w += 'e';
    else if (doubleC(w, w.length - 1) && !'lsz'.includes(w[w.length - 1])) w = w.slice(0, -1);
    else if (measure(w, w.length - 1) === 1 && cvc(w, w.length - 1)) w += 'e';
  }
  // Step 1c
  if (w.endsWith('y') && vowelIn(w, w.length - 2)) w = `${w.slice(0, -1)}i`;
  // Step 2
  const s2: [string, string][] = [
    ['ational', 'ate'], ['tional', 'tion'], ['enci', 'ence'], ['anci', 'ance'], ['izer', 'ize'], ['bli', 'ble'],
    ['alli', 'al'], ['entli', 'ent'], ['eli', 'e'], ['ousli', 'ous'], ['ization', 'ize'], ['ation', 'ate'],
    ['ator', 'ate'], ['alism', 'al'], ['iveness', 'ive'], ['fulness', 'ful'], ['ousness', 'ous'], ['aliti', 'al'],
    ['iviti', 'ive'], ['biliti', 'ble'], ['logi', 'log'],
  ];
  w = replaceSuffix(w, s2, 0);
  // Step 3
  const s3: [string, string][] = [['icate', 'ic'], ['ative', ''], ['alize', 'al'], ['iciti', 'ic'], ['ical', 'ic'], ['ful', ''], ['ness', '']];
  w = replaceSuffix(w, s3, 0);
  // Step 4
  const s4 = ['al', 'ance', 'ence', 'er', 'ic', 'able', 'ible', 'ant', 'ement', 'ment', 'ent', 'ion', 'ou', 'ism', 'ate', 'iti', 'ous', 'ive', 'ize'];
  for (const suf of s4.sort((a, b) => b.length - a.length)) {
    if (!w.endsWith(suf)) continue;
    const j = w.length - suf.length - 1;
    if (measure(w, j) > 1) {
      if (suf === 'ion') {
        if (j >= 0 && (w[j] === 's' || w[j] === 't')) w = w.slice(0, j + 1);
      } else w = w.slice(0, j + 1);
    }
    break;
  }
  // Step 5a
  if (w.endsWith('e')) {
    const m = measure(w, w.length - 2);
    if (m > 1 || (m === 1 && !cvc(w, w.length - 2))) w = w.slice(0, -1);
  }
  // Step 5b
  if (measure(w, w.length - 1) > 1 && doubleC(w, w.length - 1) && w.endsWith('l')) w = w.slice(0, -1);
  return w;
}

function replaceSuffix(w: string, rules: [string, string][], minM: number): string {
  // Longest matching suffix wins (Porter's switch on the penultimate letter is equivalent).
  let best: [string, string] | null = null;
  for (const r of rules) if (w.endsWith(r[0]) && (!best || r[0].length > best[0].length)) best = r;
  if (!best) return w;
  const stem = w.slice(0, w.length - best[0].length);
  return measure(stem, stem.length - 1) > minM ? stem + best[1] : w;
}
