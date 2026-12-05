// Build a QASPER evaluation slice (CC-BY-4.0) as an EvalSet.
//   node --experimental-strip-types scripts/kb-eval/load-qasper.ts [papers=10]
// Downloads the official dev split once into tests/eval/.cache (gitignored)
// and writes tests/eval/.cache/qasper-dev-<n>.json. Papers become Markdown
// documents; each question keeps its first annotator's answer and evidence.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const URL_TGZ = 'https://qasper-dataset.s3.us-west-2.amazonaws.com/qasper-train-dev-v0.3.tgz';
const CACHE = path.resolve('tests/eval/.cache');
const papers = Math.max(1, Number(process.argv[2] ?? 10));

interface QasperAnswer {
  unanswerable: boolean;
  extractive_spans: string[];
  yes_no: boolean | null;
  free_form_answer: string;
  evidence: string[];
}
interface QasperPaper {
  title: string;
  abstract: string;
  full_text: { section_name: string | null; paragraphs: string[] }[];
  qas: { question: string; question_id: string; answers: { answer: QasperAnswer }[] }[];
}

async function main() {
  mkdirSync(CACHE, { recursive: true });
  const tgz = path.join(CACHE, 'qasper-train-dev-v0.3.tgz');
  if (!existsSync(tgz)) {
    const res = await fetch(URL_TGZ);
    if (!res.ok) throw new Error(`download failed: ${res.status}`);
    writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
  }
  const devFile = path.join(CACHE, 'qasper-dev-v0.3.json');
  if (!existsSync(devFile)) execFileSync('tar', ['-xzf', tgz, '-C', CACHE, 'qasper-dev-v0.3.json']);
  const dev = JSON.parse(readFileSync(devFile, 'utf8')) as Record<string, QasperPaper>;

  const docs: { name: string; mime: string; text: string }[] = [];
  const items: { id: string; question: string; answers: string[]; evidence?: string[]; unanswerable?: boolean; tags: string[] }[] = [];
  for (const [paperId, p] of Object.entries(dev).slice(0, papers)) {
    const name = `${paperId}.md`;
    const parts = [`# ${p.title}`, '## Abstract', p.abstract];
    for (const s of p.full_text) {
      if (s.section_name) parts.push(`## ${s.section_name.replace(/:::/g, ' / ')}`);
      parts.push(...s.paragraphs.filter((x) => x.trim()));
    }
    docs.push({ name, mime: 'text/markdown', text: parts.join('\n\n') });
    for (const qa of p.qas) {
      const a = qa.answers[0]?.answer;
      if (!a) continue;
      const answers = a.unanswerable
        ? []
        : a.yes_no !== null
          ? [a.yes_no ? 'yes' : 'no']
          : a.extractive_spans.length
            ? a.extractive_spans
            : [a.free_form_answer];
      // Free-form and yes/no answers need a judge; keep them, tagged, for the NLI/LLM judge pass.
      const kind = a.unanswerable ? 'unanswerable' : a.yes_no !== null ? 'yes_no' : a.extractive_spans.length ? 'extractive' : 'free_form';
      items.push({
        id: `qasper-${qa.question_id}`,
        question: `${qa.question} (paper: "${p.title}")`,
        answers: answers.filter(Boolean),
        evidence: a.evidence.filter((e) => !e.startsWith('FLOAT SELECTED')),
        unanswerable: a.unanswerable || undefined,
        tags: [kind],
      });
    }
  }
  const out = path.join(CACHE, `qasper-dev-${papers}.json`);
  writeFileSync(out, JSON.stringify({ name: `qasper-dev-${papers}`, licence: 'CC-BY-4.0 (allenai/qasper)', docs, items }, null, 1));
  console.log(`wrote ${out}: ${docs.length} papers, ${items.length} questions`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
