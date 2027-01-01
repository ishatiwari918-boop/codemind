import fs from "fs";
import path from "path";
import { walk } from "./scan.js";
import { chunkFile } from "./chunk.js";
import { embed } from "./embed.js";
import { search } from "./search.js";
import { askLLM } from "./llm.js";
import { routeQuestion } from "./router.js";
import { filterChunks } from "./corrective.js";
import { trace } from "./tracing.js";

const K = { simple: 3, complex: 8 };

const SYSTEM_PROMPT = `You are a codebase assistant.
Answer ONLY using the context provided.
If the answer is not in the context, say "I could not find this in the codebase." and stop.

Style rules:
- Write plain text only. Do not use markdown: no asterisks, no bold, no headings, no bullet symbols.
- Keep the answer under 120 words, in short sentences.
- Name the key function or file in the sentence where it matters (for example: filterChunks in corrective.js).
- Do NOT list sources or line numbers at the end; they are shown to the user separately.
- Do not quote the README unless the question is about the README.`;

const label = c => `${c.file} [${c.name}] ${c.startLine}-${c.endLine}`;


export async function buildIndex(folder) {
  const files = walk(folder);
  const chunks = [];
  for (const f of files) {
    const modified = fs.statSync(f).mtime;
    for (const c of chunkFile(f, fs.readFileSync(f, "utf-8"))) {
      chunks.push({ ...c, modified });
    }
  }
  console.log(`Files: ${files.length} | Chunks: ${chunks.length}`);

  console.log("Embedding chunks...");
  for (const c of chunks) {
    c.vector = await embed(`${path.basename(c.file)} ${c.name}\n${c.text}`);
  }
  return chunks;
}


async function retrieve(chunks, question, route) {
  let found;
  await trace(
    "hybrid-search",
    async () => {
      found = await search(chunks, question, K[route]);
      return { returned: found.length, top: found.slice(0, 3).map(label) };
    },
    { kind: "retrieval", input: { question, k: K[route] } }
  );

  console.log(`\nSearch returned ${found.length} chunks:`);
  found.forEach(c =>
    console.log(
      c.score.toFixed(3),
      `(vector ${c.vectorScore.toFixed(2)}, keyword ${c.keyword.toFixed(2)})`,
      label(c)
    )
  );

  let filtered;
  await trace(
    "corrective-filter",
    async () => {
      filtered = filterChunks(found);
      return { kept: filtered.kept.length, dropped: filtered.dropped };
    },
    { kind: "tool" }
  );

  const { kept, dropped } = filtered;
  console.log(`\nCorrective filter: kept ${kept.length}, dropped ${dropped}`);
  kept.forEach(c =>
    console.log(c.finalScore.toFixed(3), c.stale ? "(stale)" : "(fresh)", label(c))
  );
  return kept;
}


async function generate(kept, question) {
  const context = kept
    .map(
      (c, i) =>
        `[Source ${i + 1}: ${c.file}, ${c.name}, lines ${c.startLine}-${c.endLine}]\n${c.text}`
    )
    .join("\n\n");
  return askLLM(
    SYSTEM_PROMPT,
    `Context:\n${context}\n\nQuestion: ${question}`,
    "llm-answer"
  );
}

async function runPipeline(question, getChunks) {
  let route;
  await trace(
    "route-question",
    async () => {
      route = await routeQuestion(question);
      return { route };
    },
    { input: { question } }
  );
  console.log("Route:", route);

  if (route === "general") {
    const answer = await askLLM(
      "You are a helpful programming assistant. Be concise. Write plain text without markdown.",
      question,
      "llm-general"
    );
    return { route, answer, sources: [] };
  }

  let chunks;
  await trace(
    "load-chunks",
    async () => {
      chunks = await getChunks();
      return { chunks: chunks.length };
    },
    { kind: "tool" }
  );

  let kept;
  await trace(
    "retrieve-chunks",
    async () => {
      kept = await retrieve(chunks, question, route);
      return { kept: kept.length, sources: kept.map(label) };
    },
    { kind: "retrieval", input: { question, route } }
  );

  if (kept.length === 0) {
    return { route, answer: "I could not find this in the codebase.", sources: [] };
  }
  return { route, answer: await generate(kept, question), sources: kept };
}

export async function answerQuestion(question, getChunks) {
  let result;
  await trace(
    "answer-question",
    async () => {
      result = await runPipeline(question, getChunks);
      return {
        route: result.route,
        sources: result.sources.length,
        answer_chars: result.answer.length,
      };
    },
    { input: { question } }
  );
  return result;
}