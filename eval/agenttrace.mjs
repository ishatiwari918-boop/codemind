import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Run by the AgentTrace eval gate (see .github/workflows/eval.yml).
// Retrieval only: it runs the real search and relevance filter, makes no model calls and needs no secrets.
// AGENTTRACE_TARGET_DIR is the code under test (the base or the pull request checkout).
// This script and the questions always come from the pull request.

const here = path.dirname(fileURLToPath(import.meta.url));
const target = process.env.AGENTTRACE_TARGET_DIR ?? path.resolve(here, "..");
const label = process.env.AGENTTRACE_LABEL ?? "local";
const sdkDir = process.env.AGENTTRACE_SDK_DIR;
if (!sdkDir) {
  console.error("This script is run by the AgentTrace eval gate (AGENTTRACE_SDK_DIR is not set).");
  process.exit(2);
}

const slash = (p) => String(p).replace(/\\/g, "/");
const base = (p) => slash(p).split("/").pop();
const pad = (n) => String(n).padStart(2, "0");
const load = (dir, file) => import(pathToFileURL(path.join(dir, file)).href);

const { evaluate, scorer } = await load(sdkDir, "src/index.ts");

// CodeMind reads its .env from the current folder, so work from the code under test.
process.chdir(target);
const { buildIndex } = await load(target, "pipeline.js");
const { search } = await load(target, "search.js");
const { filterChunks } = await load(target, "corrective.js");
const { answerable, unanswerable } = await import("./questions.js");

// Index the code under test. Leave eval/ out: it contains the questions themselves.
const allChunks = await buildIndex(target);
const chunks = allChunks.filter((c) => {
  const rel = slash(path.relative(target, path.resolve(c.file)));
  return !rel.startsWith("eval/");
});
console.log(`Side: ${label} | chunks indexed: ${chunks.length}`);

const items = [
  ...answerable.map((q, i) => ({
    key: `a${pad(i + 1)}`,
    input: q.question,
    expected: { answerable: true, file: q.file, names: q.names },
    metadata: { type: "answerable" },
  })),
  ...unanswerable.map((q, i) => ({
    key: `u${pad(i + 1)}`,
    input: q,
    expected: { answerable: false },
    metadata: { type: "unanswerable" },
  })),
];

const retrievalChunk = scorer("retrieval_chunk", ({ output, expected }) => {
  if (!expected?.file) return null;
  const sources = Array.isArray(output?.sources) ? output.sources : [];
  const hit = sources.some(
    (s) =>
      base(s.file) === expected.file &&
      (!expected.names || expected.names.some((n) => s.name === n || String(s.name).startsWith(n + " ")))
  );
  const got = sources.slice(0, 4).map((s) => `${base(s.file)}[${s.name}]`).join(", ") || "nothing";
  return {
    score: hit ? 1 : 0,
    passed: hit,
    reason: hit ? undefined : `wanted ${expected.file}, kept: ${got}`,
  };
});

const refusalBehavior = scorer("refusal_behavior", ({ output, expected }) => {
  const refused = String(output?.answer ?? "").toLowerCase().includes("could not find");
  if (expected?.answerable === false) {
    return {
      score: refused ? 1 : 0,
      passed: refused,
      reason: refused ? undefined : "answered a question the codebase cannot answer",
    };
  }
  if (expected?.answerable === true) {
    return {
      score: refused ? 0 : 1,
      passed: !refused,
      reason: refused ? "refused a question the codebase can answer" : undefined,
    };
  }
  return null;
});

// Same search and filter as the pipeline, with no router and no model call.
// If the filter keeps nothing, the real pipeline would answer "I could not find this in the codebase."
const task = async (question) => {
  const realLog = console.log;
  console.log = () => {};
  try {
    const found = await search(chunks, question, 3);
    const { kept } = filterChunks(found);
    return {
      route: "retrieval-only",
      answer: kept.length === 0 ? "I could not find this in the codebase." : "(retrieval only: no answer generated)",
      sources: kept.map((c) => ({ file: c.file, name: c.name })),
    };
  } finally {
    console.log = realLog;
  }
};

await evaluate({
  apiKey: process.env.AGENTTRACE_API_KEY,
  baseUrl: process.env.AGENTTRACE_URL,
  name: label,
  dataset: "codemind-qa",
  items,
  task,
  scorers: [retrievalChunk, refusalBehavior],
  concurrency: 1,
  config: { mode: "retrieval", side: label, chunks: chunks.length },
});