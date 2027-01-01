import pkg from "@ishatiwari/agenttrace";

const { AgentTrace } = pkg;

let tracer;

// Tracing is optional: without a key, every helper just runs the function.
function getTracer() {
  if (tracer === undefined) {
    const apiKey = process.env.AGENTTRACE_API_KEY || process.env.AGENTTRACE_KEY;
    tracer = apiKey
      ? new AgentTrace({
          apiKey,
          baseUrl: process.env.AGENTTRACE_URL || "http://localhost:4000",
        })
      : null;
  }
  return tracer;
}

export const trace = (name, fn, options) => {
  const t = getTracer();
  return t ? t.trace(name, fn, options) : fn();
};

export const llm = (name, fn, options) => {
  const t = getTracer();
  return t ? t.llm(name, fn, options) : fn();
};

export const shutdown = () => {
  const t = getTracer();
  return t ? t.shutdown() : Promise.resolve();
};