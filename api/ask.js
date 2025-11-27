import axios from "axios";
import * as XLSX from "xlsx";
import cheerio from "cheerio";

/* ------------------------------------------------------
   GLOBAL CACHE (persists across Vercel Lambda warm calls)
------------------------------------------------------- */
let CACHE = {
  loaded: false,
  rows: [],
  embeddings: [],
  fetchCache: {}
};

/* ---------------- Utility Functions ------------------- */

function normalizeText(str) {
  return (str || "").toString().replace(/\s+/g, " ").trim();
}

/* Extract readable text from HTML */
function extractHTML(html) {
  const $ = cheerio.load(html);

  const selectors = [
    "article", ".article", ".post", ".entry-content", ".content", "#main"
  ];

  let text = "";

  for (const s of selectors) {
    if ($(s).length) {
      $(s).each((i, el) => (text += $(el).text() + "\n"));
      if (text.trim().length > 300) break;
    }
  }

  if (!text.trim()) {
    $("p").each((i, el) => (text += $(el).text() + "\n"));
  }

  return normalizeText(text);
}

/* Fetch webpage content */
async function fetchWebpage(url) {
  try {
    const resp = await axios.get(url, {
      timeout: 20000,
      headers: { "User-Agent": "Mozilla/5.0" }
    });

    return extractHTML(resp.data);
  } catch (e) {
    return "";
  }
}

/* Cosine similarity */
function cosine(a, b) {
  let dot = 0,
    na = 0,
    nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/* HuggingFace free embedding model */
async function embed(text) {
  try {
    const resp = await axios.post(
      "https://api-inference.huggingface.co/models/sentence-transformers/all-MiniLM-L6-v2",
      { inputs: text },
      { headers: { "Content-Type": "application/json" }, timeout: 30000 }
    );

    return resp.data[0].embedding;
  } catch {
    return null;
  }
}

/* Chunked summarization for long webpage text */
async function summarizeLong(text) {
  const CHUNK_SIZE = 1200;
  const chunks = [];

  for (let i = 0; i < text.length; i += CHUNK_SIZE) {
    chunks.push(text.slice(i, i + CHUNK_SIZE));
  }

  const summaries = [];

  for (const chunk of chunks) {
    const resp = await axios.post(
      "https://api-inference.huggingface.co/models/facebook/bart-large-cnn",
      { inputs: chunk },
      { headers: { "Content-Type": "application/json" } }
    );

    summaries.push(resp.data?.[0]?.summary_text || "");
  }

  // final summary of summaries
  const finalResp = await axios.post(
    "https://api-inference.huggingface.co/models/facebook/bart-large-cnn",
    { inputs: summaries.join(" ") }
  );

  return finalResp.data?.[0]?.summary_text || summaries.join(" ");
}

/* QA from summary */
async function answerQA(question, context) {
  try {
    const resp = await axios.post(
      "https://api-inference.huggingface.co/models/deepset/roberta-base-squad2",
      { inputs: { question, context: context.slice(0, 2500) } }
    );

    return resp.data.answer || "";
  } catch {
    return "";
  }
}

/* General fallback answer */
async function generalAnswer(question) {
  try {
    const resp = await axios.post(
      "https://api-inference.huggingface.co/models/google/flan-t5-base",
      { inputs: question }
    );
    return resp.data?.[0]?.generated_text || "";
  } catch {
    return "I could not answer that.";
  }
}

/* ---------------- Excel Loader + Embedding Cache ---------------- */

async function loadExcelIntoCache() {
  if (CACHE.loaded) return;

  const workbook = XLSX.readFile("./data/topics.xlsx");
  let allRows = [];

  // read ALL sheets
  for (const sheet of workbook.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheet], { defval: "" });
    allRows = allRows.concat(rows);
  }

  CACHE.rows = allRows;
  CACHE.embeddings = [];

  // build semantic embeddings for search
  for (const row of allRows) {
    const text =
      `${row["Topic"] || ""} ${row["Reference Title"] || ""} ${row["Key Takeaway / How to Use"] || ""}`;
    const emb = await embed(normalizeText(text));
    CACHE.embeddings.push(emb);
  }

  CACHE.loaded = true;
}

/* ----------------------- MAIN HANDLER ------------------------ */

export default async function handler(req, res) {
  if (req.method !== "POST")
    return res.status(405).json({ error: "Use POST with question" });

  const { question } = req.body;

  if (!question)
    return res.status(400).json({ error: "Missing question" });

  /* 1) Load + cache Excel */
  await loadExcelIntoCache();

  /* 2) Embed user question */
  const qEmbedding = await embed(question);

  if (!qEmbedding)
    return res.json({ source: "general", answer: await generalAnswer(question) });

  /* 3) Semantic search through ALL rows */
  let bestIdx = -1;
  let bestScore = -1;

  for (let i = 0; i < CACHE.rows.length; i++) {
    const rowEmb = CACHE.embeddings[i];
    if (!rowEmb) continue;

    const sim = cosine(qEmbedding, rowEmb);

    if (sim > bestScore) {
      bestScore = sim;
      bestIdx = i;
    }
  }

  /* If similarity is low → general answer */
  if (bestScore < 0.45)
    return res.json({ source: "general", answer: await generalAnswer(question) });

  /* 4) Found best matching Excel row */
  const row = CACHE.rows[bestIdx];

  const url = row["Primary URL"];
  const topic = row["Topic"];
  const reference = row["Reference Title"];
  const takeaway = row["Key Takeaway / How to Use"];

  /* 5) Fetch webpage text */
  const fullText = await fetchWebpage(url);

  if (!fullText)
    return res.json({
      source: "excel",
      topic,
      url,
      error: "Page text could not be extracted"
    });

  /* 6) Chunked summarization */
  const summary = await summarizeLong(fullText);

  /* 7) Q&A from summary */
  let answer = await answerQA(question, summary);

  if (!answer)
    answer = summary.split(".").slice(0, 2).join(".") + ".";

  /* 8) Final JSON response */
  return res.json({
    source: "excel",
    topic,
    reference,
    url,
    takeaway,
    similarity_score: bestScore,
    summary,
    answer
  });
}
