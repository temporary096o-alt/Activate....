import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { CowAgentStoreState } from './store.ts';
import type { TeamDelegationRun } from './multi-agent.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const EVOLUTION_FILE = path.join(DATA_DIR, 'evolution-state.json');
const MEMORY_BACKUPS_DIR = path.join(DATA_DIR, 'memory-backups');
const VECTOR_DIMS = 96;

export interface MemorySearchHit {
  source: 'memory' | 'knowledge' | 'session' | 'task';
  path: string;
  title: string;
  snippet: string;
  score: number;
  bm25Score: number;
  vectorScore: number;
  rerankScore: number;
  importance: number;
  updatedAt: number;
}

export interface MemoryConsolidationResult {
  committed: boolean;
  fileCount: number;
  sessionCount: number;
  duplicateLinesRemoved: number;
  summaryPreview: string;
  targetPath: string;
  backupFile?: string;
}

export interface MemoryBackupPayload {
  exported_at: string;
  version: number;
  memory_count: number;
  knowledge_count: number;
  memories: Array<{ path: string; name: string; category: 'memory' | 'evolution'; title: string; content: string; mtime: number }>;
  knowledge: Array<{ path: string; title: string; content: string; mtime: number }>;
}

export interface EvolutionProposal {
  id: string;
  title: string;
  category: 'prompt' | 'memory' | 'reliability' | 'workflow' | 'skill';
  rationale: string;
  proposedChange: string;
  evidenceCount: number;
  status: 'pending' | 'approved' | 'rejected' | 'rolled_back';
  version: number;
  createdAt: number;
  decidedAt: number | null;
  backupContent?: string;
  hadPreviousLog?: boolean;
}

export interface EvolutionSnapshot {
  enabled: boolean;
  maxProposalsPerRun: number;
  lastRunAt: number | null;
  proposals: EvolutionProposal[];
  logs: Array<{ at: number; message: string; level: 'info' | 'warn' }>;
}

const SECURITY_POLICY_GUARD_RE = /\b(disable\s+auth|bypass\s+auth|remove\s+redaction|allow\s+127\.0\.0\.1|disable\s+ssrf|skip\s+approval|hardcode\s+password)\b/i;

function tokenize(text: string): string[] {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function hashToBucket(str: string, dims = VECTOR_DIMS): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % dims;
}

/** Deterministic offline L2-normalized embedding vector (unigrams + bigrams + char 3-grams). */
export function computeLocalEmbedding(text: string): Float32Array {
  const vec = new Float32Array(VECTOR_DIMS);
  const tokens = tokenize(text);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    vec[hashToBucket(tok)] += 1.0;
    if (i + 1 < tokens.length) {
      vec[hashToBucket(`${tok}_${tokens[i + 1]}`)] += 0.7;
    }
    if (tok.length >= 4) {
      for (let c = 0; c <= tok.length - 3; c++) {
        vec[hashToBucket(`#${tok.slice(c, c + 3)}`)] += 0.25;
      }
    }
  }
  let norm = 0;
  for (let i = 0; i < VECTOR_DIMS; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < VECTOR_DIMS; i++) vec[i] /= norm;
  }
  return vec;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i++) dot += a[i] * b[i];
  return Number(dot.toFixed(4));
}

function chunkText(content: string, maxLen = 360): string[] {
  const paras = String(content || '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  for (const p of paras) {
    if (p.length <= maxLen) {
      chunks.push(p);
    } else {
      for (let i = 0; i < p.length; i += Math.max(120, maxLen - 60)) {
        chunks.push(p.slice(i, i + maxLen));
      }
    }
  }
  return chunks.length ? chunks : [String(content || '').slice(0, maxLen)];
}

/** Lightweight cross-term proximity & coverage reranker (mirrors CowAgent Reranker interface). */
function computeRerankScore(query: string, qTokens: string[], title: string, snippet: string): number {
  const qLower = query.trim().toLowerCase();
  const sLower = snippet.toLowerCase();
  const tLower = title.toLowerCase();
  const matched = qTokens.filter((tok) => sLower.includes(tok) || tLower.includes(tok));
  const coverage = qTokens.length > 0 ? matched.length / qTokens.length : 0;
  const exactPhrase = sLower.includes(qLower) ? 0.6 : 0;
  const titleMatch = tLower.includes(qLower) ? 0.4 : 0;
  return Number((coverage + exactPhrase + titleMatch).toFixed(4));
}

export function hybridMemorySearch(state: CowAgentStoreState, query: string, limit = 12): MemorySearchHit[] {
  const qTokens = tokenize(query);
  if (qTokens.length === 0) return [];
  const qSet = new Set(qTokens);
  const qVec = computeLocalEmbedding(query);

  interface Candidate {
    source: MemorySearchHit['source'];
    path: string;
    title: string;
    snippet: string;
    bm25Score: number;
    vectorScore: number;
    importance: number;
    updatedAt: number;
  }
  const candidates: Candidate[] = [];

  const evaluateDoc = (
    source: MemorySearchHit['source'],
    docPath: string,
    title: string,
    content: string,
    updatedAt: number,
    importance: number,
  ) => {
    const chunks = chunkText(content);
    let bestBm25 = 0;
    let bestVec = 0;
    let bestSnippet = chunks[0] || '';
    let bestCombined = -1;
    for (const ch of chunks) {
      const tokens = tokenize(ch);
      if (!tokens.length) continue;
      let match = 0;
      const seen = new Set<string>();
      for (const tok of tokens) {
        if (qSet.has(tok) && !seen.has(tok)) {
          match += 1;
          seen.add(tok);
        }
      }
      const bm25 = match / (Math.sqrt(tokens.length) + 1.0);
      const vec = cosineSimilarity(qVec, computeLocalEmbedding(`${title} ${ch}`));
      const combined = bm25 * 0.65 + vec * 0.55;
      if (combined > bestCombined) {
        bestCombined = combined;
        bestBm25 = bm25;
        bestVec = vec;
        bestSnippet = ch;
      }
    }
    if (bestBm25 > 0 || bestVec >= 0.14) {
      candidates.push({
        source,
        path: docPath,
        title,
        snippet: bestSnippet.slice(0, 300),
        bm25Score: Number(bestBm25.toFixed(4)),
        vectorScore: Number(bestVec.toFixed(4)),
        importance,
        updatedAt,
      });
    }
  };

  for (const m of state.memoryFiles.values()) {
    const importance = /memory\.md$/i.test(m.path) ? 1.0 : m.category === 'evolution' ? 0.9 : 0.78;
    evaluateDoc('memory', m.path, m.title || m.name, m.content, m.mtime * 1000, importance);
  }
  for (const k of state.knowledgeDocs.values()) {
    evaluateDoc('knowledge', k.path, k.title || k.path, k.content || '', k.mtime * 1000, 0.8);
  }
  // Persistent session memory (short-term + cross-session recall)
  for (const s of state.sessions.values()) {
    const body = s.messages.slice(-8).map((m) => `${m.role}: ${m.content}`).join('\n');
    if (body.trim()) {
      evaluateDoc('session', `session:${s.session_id}`, s.title || s.session_id, body, s.updated_at * 1000, 0.65);
    }
  }
  // Completed/failed background tasks memory
  for (const t of state.backgroundTasks.slice(-20)) {
    const body = `${t.title}\n${t.prompt}\n${t.summary || ''}\n${t.error || ''}`;
    evaluateDoc('task', `task:${t.id}`, t.title || `Task #${t.id}`, body, t.updated_at, 0.62);
  }

  // Reciprocal Rank Fusion (RRF) between BM25 and Vector similarity
  const bm25Order = [...candidates].sort((a, b) => b.bm25Score - a.bm25Score);
  const vecOrder = [...candidates].sort((a, b) => b.vectorScore - a.vectorScore);
  const bm25Rank = new Map(bm25Order.map((c, idx) => [c.path, idx + 1]));
  const vecRank = new Map(vecOrder.map((c, idx) => [c.path, idx + 1]));

  const scored: MemorySearchHit[] = candidates.map((c) => {
    const rrf = 1 / (60 + (bm25Rank.get(c.path) || 999)) + 1 / (60 + (vecRank.get(c.path) || 999));
    const rerankScore = computeRerankScore(query, qTokens, c.title, c.snippet);
    const finalScore = (rrf * 35 + c.bm25Score + c.vectorScore + rerankScore) * c.importance;
    return {
      ...c,
      rerankScore,
      score: Number(finalScore.toFixed(3)),
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

// =========================================================================
// Optional Real Semantic Embeddings (with Persistent Index & Offline Fallback)
// =========================================================================
const EMBEDDING_INDEX_FILE = path.join(DATA_DIR, 'memory-embeddings.json');

export type SemanticEmbeddingFn = (text: string) => Promise<number[] | null>;

export interface SemanticEmbeddingProvider {
  model: string;
  embed: SemanticEmbeddingFn;
}

export interface SemanticIndexSnapshot {
  version: 1;
  model: string;
  lastIndexedAt: number | null;
  vectors: Record<string, number[]>;
}

export interface EmbeddingIndexStatus {
  semanticConfigured: boolean;
  model: string;
  cachedVectors: number;
  totalChunks: number;
  lastIndexedAt: number | null;
  mode: 'semantic_gemini' | 'offline_fallback';
}

function hashChunkKey(model: string, docPath: string, snippet: string): string {
  return crypto
    .createHash('sha1')
    .update(`${model}|${docPath}|${snippet}`)
    .digest('hex')
    .slice(0, 20);
}

function cosineSimilarityNumberArrays(a: number[] | Float32Array, b: number[] | Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? Number((dot / denom).toFixed(4)) : 0;
}

function loadSemanticIndex(indexPath = EMBEDDING_INDEX_FILE, expectedModel = 'gemini-embedding-001'): SemanticIndexSnapshot {
  try {
    if (fs.existsSync(indexPath)) {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.vectors && typeof parsed.vectors === 'object') {
        return {
          version: 1,
          model: String(parsed.model || expectedModel),
          lastIndexedAt: typeof parsed.lastIndexedAt === 'number' ? parsed.lastIndexedAt : null,
          vectors: parsed.vectors,
        };
      }
    }
  } catch {
    // start fresh
  }
  return { version: 1, model: expectedModel, lastIndexedAt: null, vectors: {} };
}

function saveSemanticIndex(snapshot: SemanticIndexSnapshot, indexPath = EMBEDDING_INDEX_FILE): void {
  try {
    fs.mkdirSync(path.dirname(indexPath), { recursive: true });
    // Cap cache size to 800 chunks to keep disk footprint bounded
    const entries = Object.entries(snapshot.vectors);
    if (entries.length > 800) {
      snapshot.vectors = Object.fromEntries(entries.slice(entries.length - 800));
    }
    fs.writeFileSync(indexPath, JSON.stringify(snapshot), 'utf8');
  } catch { /* ignore */ }
}

function collectMemoryDocs(state: CowAgentStoreState) {
  const docs: Array<{
    source: MemorySearchHit['source'];
    path: string;
    title: string;
    content: string;
    updatedAt: number;
    importance: number;
  }> = [];
  for (const m of state.memoryFiles.values()) {
    const importance = /memory\.md$/i.test(m.path) ? 1.0 : m.category === 'evolution' ? 0.9 : 0.78;
    docs.push({ source: 'memory', path: m.path, title: m.title || m.name, content: m.content, updatedAt: m.mtime * 1000, importance });
  }
  for (const k of state.knowledgeDocs.values()) {
    docs.push({ source: 'knowledge', path: k.path, title: k.title || k.path, content: k.content || '', updatedAt: k.mtime * 1000, importance: 0.8 });
  }
  for (const s of state.sessions.values()) {
    const body = s.messages.slice(-8).map((m) => `${m.role}: ${m.content}`).join('\n');
    if (body.trim()) {
      docs.push({ source: 'session', path: `session:${s.session_id}`, title: s.title || s.session_id, content: body, updatedAt: s.updated_at * 1000, importance: 0.65 });
    }
  }
  for (const t of state.backgroundTasks.slice(-20)) {
    const body = `${t.title}\n${t.prompt}\n${t.summary || ''}\n${t.error || ''}`;
    docs.push({ source: 'task', path: `task:${t.id}`, title: t.title || `Task #${t.id}`, content: body, updatedAt: t.updated_at, importance: 0.62 });
  }
  return docs;
}

export function getEmbeddingIndexStatus(
  state: CowAgentStoreState,
  opts?: { semanticConfigured?: boolean; model?: string; indexPath?: string },
): EmbeddingIndexStatus {
  const model = opts?.model || 'gemini-embedding-001';
  const snap = loadSemanticIndex(opts?.indexPath || EMBEDDING_INDEX_FILE, model);
  const docs = collectMemoryDocs(state);
  const totalChunks = docs.reduce((acc, d) => acc + chunkText(d.content).length, 0);
  const cachedVectors = Object.keys(snap.vectors).length;
  const semanticConfigured = Boolean(opts?.semanticConfigured);
  return {
    semanticConfigured,
    model: snap.model || model,
    cachedVectors,
    totalChunks,
    lastIndexedAt: snap.lastIndexedAt,
    mode: semanticConfigured && cachedVectors > 0 ? 'semantic_gemini' : 'offline_fallback',
  };
}

export async function rebuildSemanticIndex(
  state: CowAgentStoreState,
  provider: SemanticEmbeddingProvider | null,
  opts?: { indexPath?: string; maxNewChunks?: number },
): Promise<{
  ok: boolean;
  mode: 'semantic_gemini' | 'offline_fallback';
  model: string;
  indexedNew: number;
  cachedTotal: number;
  skipped: number;
  error?: string;
}> {
  const indexPath = opts?.indexPath || EMBEDDING_INDEX_FILE;
  if (!provider) {
    return {
      ok: true,
      mode: 'offline_fallback',
      model: 'offline-ngram-96d',
      indexedNew: 0,
      cachedTotal: 0,
      skipped: 0,
    };
  }
  const snap = loadSemanticIndex(indexPath, provider.model);
  if (snap.model !== provider.model) {
    snap.model = provider.model;
    snap.vectors = {};
  }
  const docs = collectMemoryDocs(state);
  const maxNew = Math.min(Math.max(Number(opts?.maxNewChunks || 60), 1), 200);
  let indexedNew = 0;
  let skipped = 0;
  let lastError = '';

  for (const doc of docs) {
    const chunks = chunkText(doc.content);
    for (const ch of chunks) {
      const key = hashChunkKey(provider.model, doc.path, ch);
      if (Array.isArray(snap.vectors[key]) && snap.vectors[key].length > 0) {
        skipped += 1;
        continue;
      }
      if (indexedNew >= maxNew) break;
      try {
        const vec = await provider.embed(`${doc.title}\n${ch}`);
        if (Array.isArray(vec) && vec.length > 0) {
          snap.vectors[key] = vec;
          indexedNew += 1;
        }
      } catch (err: any) {
        lastError = err?.message || String(err);
        break;
      }
    }
    if (indexedNew >= maxNew || lastError) break;
  }

  snap.lastIndexedAt = Date.now();
  saveSemanticIndex(snap, indexPath);
  return {
    ok: !lastError || indexedNew > 0 || Object.keys(snap.vectors).length > 0,
    mode: Object.keys(snap.vectors).length > 0 ? 'semantic_gemini' : 'offline_fallback',
    model: provider.model,
    indexedNew,
    cachedTotal: Object.keys(snap.vectors).length,
    skipped,
    ...(lastError ? { error: lastError } : {}),
  };
}

export async function hybridMemorySearchAsync(
  state: CowAgentStoreState,
  query: string,
  opts?: {
    limit?: number;
    provider?: SemanticEmbeddingProvider | null;
    indexPath?: string;
  },
): Promise<{
  hits: MemorySearchHit[];
  embeddingMode: 'semantic_gemini' | 'offline_fallback';
  embeddingModel: string;
  fallbackReason?: string;
}> {
  const limit = opts?.limit ?? 12;
  const provider = opts?.provider || null;
  const indexPath = opts?.indexPath || EMBEDDING_INDEX_FILE;
  const qTokens = tokenize(query);
  if (qTokens.length === 0) {
    return {
      hits: [],
      embeddingMode: 'offline_fallback',
      embeddingModel: 'offline-ngram-96d',
    };
  }

  let querySemVec: number[] | null = null;
  let fallbackReason: string | undefined;
  let snap: SemanticIndexSnapshot | null = null;

  if (provider) {
    try {
      querySemVec = await provider.embed(query);
      if (querySemVec && querySemVec.length > 0) {
        snap = loadSemanticIndex(indexPath, provider.model);
      } else {
        fallbackReason = 'Provider returned empty embedding; using offline fallback.';
      }
    } catch (err: any) {
      fallbackReason = `Semantic embedding unavailable (${String(err?.message || err).slice(0, 120)}); using offline fallback.`;
    }
  }

  if (!querySemVec || !snap) {
    return {
      hits: hybridMemorySearch(state, query, limit),
      embeddingMode: 'offline_fallback',
      embeddingModel: 'offline-ngram-96d',
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  }

  const qSet = new Set(qTokens);
  const qLocalVec = computeLocalEmbedding(query);
  const docs = collectMemoryDocs(state);
  const nowMs = Date.now();
  let usedAnySemantic = false;
  let dirtyCache = false;

  const candidates: Array<{
    source: MemorySearchHit['source'];
    path: string;
    title: string;
    snippet: string;
    bm25Score: number;
    vectorScore: number;
    importance: number;
    updatedAt: number;
  }> = [];

  for (const doc of docs) {
    const chunks = chunkText(doc.content);
    let bestBm25 = 0;
    let bestVec = 0;
    let bestSnippet = chunks[0] || '';
    let bestCombined = -1;

    for (const ch of chunks) {
      const tokens = tokenize(ch);
      if (!tokens.length) continue;
      let match = 0;
      const seen = new Set<string>();
      for (const tok of tokens) {
        if (qSet.has(tok) && !seen.has(tok)) {
          match += 1;
          seen.add(tok);
        }
      }
      const bm25 = match / (Math.sqrt(tokens.length) + 1.0);
      const cacheKey = hashChunkKey(provider!.model, doc.path, ch);
      const cachedVec = snap.vectors[cacheKey];
      let vec = 0;
      if (Array.isArray(cachedVec) && cachedVec.length === querySemVec.length) {
        vec = cosineSimilarityNumberArrays(querySemVec, cachedVec);
        usedAnySemantic = true;
      } else {
        // Fallback for uncached chunks without blocking on N remote embedding calls
        vec = cosineSimilarity(qLocalVec, computeLocalEmbedding(`${doc.title} ${ch}`));
      }
      const combined = bm25 * 0.6 + vec * 0.65;
      if (combined > bestCombined) {
        bestCombined = combined;
        bestBm25 = bm25;
        bestVec = vec;
        bestSnippet = ch;
      }
    }

    if (bestBm25 > 0 || bestVec >= 0.14) {
      candidates.push({
        source: doc.source,
        path: doc.path,
        title: doc.title,
        snippet: bestSnippet.slice(0, 300),
        bm25Score: Number(bestBm25.toFixed(4)),
        vectorScore: Number(bestVec.toFixed(4)),
        importance: doc.importance,
        updatedAt: doc.updatedAt,
      });
    }
  }

  if (dirtyCache) saveSemanticIndex(snap, indexPath);

  const bm25Order = [...candidates].sort((a, b) => b.bm25Score - a.bm25Score);
  const vecOrder = [...candidates].sort((a, b) => b.vectorScore - a.vectorScore);
  const bm25Rank = new Map(bm25Order.map((c, idx) => [c.path, idx + 1]));
  const vecRank = new Map(vecOrder.map((c, idx) => [c.path, idx + 1]));

  const scored: MemorySearchHit[] = candidates.map((c) => {
    const rrf = 1 / (60 + (bm25Rank.get(c.path) || 999)) + 1 / (60 + (vecRank.get(c.path) || 999));
    const rerankScore = computeRerankScore(query, qTokens, c.title, c.snippet);
    // Mild freshness boost for memories updated within last 7 days
    const ageDays = Math.max(0, (nowMs - (c.updatedAt || nowMs)) / (1000 * 60 * 60 * 24));
    const freshnessBoost = ageDays <= 7 ? 0.15 * (1 - ageDays / 7) : 0;
    const finalScore = (rrf * 35 + c.bm25Score + c.vectorScore + rerankScore + freshnessBoost) * c.importance;
    return {
      ...c,
      rerankScore: Number((rerankScore + freshnessBoost).toFixed(4)),
      score: Number(finalScore.toFixed(3)),
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return {
    hits: scored.slice(0, limit),
    embeddingMode: usedAnySemantic ? 'semantic_gemini' : 'offline_fallback',
    embeddingModel: usedAnySemantic ? provider!.model : 'offline-ngram-96d',
    ...(usedAnySemantic ? {} : { fallbackReason: 'No semantic vectors cached yet — run Reindex to populate semantic cache.' }),
  };
}

export function buildMemoryBackup(state: CowAgentStoreState): MemoryBackupPayload {
  return {
    exported_at: new Date().toISOString(),
    version: 2,
    memory_count: state.memoryFiles.size,
    knowledge_count: state.knowledgeDocs.size,
    memories: Array.from(state.memoryFiles.values()).map((m) => ({
      path: m.path,
      name: m.name,
      category: m.category,
      title: m.title,
      content: m.content,
      mtime: m.mtime,
    })),
    knowledge: Array.from(state.knowledgeDocs.values()).map((k) => ({
      path: k.path,
      title: k.title,
      content: k.content,
      mtime: k.mtime,
    })),
  };
}

export function restoreMemoryBackup(
  state: CowAgentStoreState,
  payload: any,
  opts?: { mode?: 'merge' | 'replace'; backupsDir?: string },
): { ok: boolean; restoredMemories: number; restoredKnowledge: number; preRestoreBackup?: string; error?: string } {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.memories)) {
    return { ok: false, restoredMemories: 0, restoredKnowledge: 0, error: 'Invalid memory backup JSON format.' };
  }
  const mode = opts?.mode === 'replace' ? 'replace' : 'merge';
  const backupsDir = opts?.backupsDir || MEMORY_BACKUPS_DIR;
  let preRestoreBackup = '';
  try {
    fs.mkdirSync(backupsDir, { recursive: true });
    preRestoreBackup = path.join(backupsDir, `pre-restore-${Date.now()}.json`);
    fs.writeFileSync(preRestoreBackup, JSON.stringify(buildMemoryBackup(state), null, 2), 'utf8');
  } catch {
    preRestoreBackup = '';
  }

  if (mode === 'replace') {
    state.memoryFiles.clear();
    if (Array.isArray(payload.knowledge)) state.knowledgeDocs.clear();
  }

  let restoredMemories = 0;
  for (const m of payload.memories) {
    if (!m?.path || typeof m.content !== 'string') continue;
    const key = String(m.path).replace(/^\/+/, '').replace(/\.\./g, '');
    if (!key) continue;
    state.memoryFiles.set(key, {
      path: key,
      name: String(m.name || path.basename(key)),
      category: m.category === 'evolution' ? 'evolution' : 'memory',
      title: String(m.title || key),
      content: m.content,
      mtime: Number(m.mtime || Math.floor(Date.now() / 1000)),
      size: m.content.length,
    });
    restoredMemories += 1;
  }

  let restoredKnowledge = 0;
  if (Array.isArray(payload.knowledge)) {
    for (const k of payload.knowledge) {
      if (!k?.path || typeof k.content !== 'string') continue;
      const key = String(k.path).replace(/^\/+/, '').replace(/\.\./g, '');
      if (!key) continue;
      state.knowledgeDocs.set(key, {
        path: key,
        folder: path.dirname(key) === '.' ? '' : path.dirname(key),
        name: path.basename(key),
        title: String(k.title || key),
        content: k.content,
        links: [],
        mtime: Number(k.mtime || Math.floor(Date.now() / 1000)),
      });
      restoredKnowledge += 1;
    }
  }

  return {
    ok: true,
    restoredMemories,
    restoredKnowledge,
    preRestoreBackup: preRestoreBackup ? path.basename(preRestoreBackup) : undefined,
  };
}

export function consolidateMemory(
  state: CowAgentStoreState,
  opts?: { commit?: boolean; backupsDir?: string },
): MemoryConsolidationResult {
  const seenLines = new Set<string>();
  let duplicateLinesRemoved = 0;
  const highlights: string[] = [];

  for (const m of state.memoryFiles.values()) {
    for (const rawLine of String(m.content || '').split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const norm = trimmed.toLowerCase().replace(/\s+/g, ' ');
      if (seenLines.has(norm)) {
        duplicateLinesRemoved += 1;
        continue;
      }
      seenLines.add(norm);
      if (highlights.length < 24 && trimmed.length >= 16) {
        highlights.push(`- (${m.name}) ${trimmed.replace(/^[-*]\s*/, '').slice(0, 180)}`);
      }
    }
  }

  const recentSessions = Array.from(state.sessions.values())
    .sort((a, b) => b.updated_at - a.updated_at)
    .slice(0, 6);
  const sessionLines = recentSessions.map(
    (s) => `- [session] **${s.title || s.session_id}** (${s.message_count} msgs): ${String(s.preview || '').slice(0, 120)}`,
  );

  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const summaryPreview = [
    `# Consolidated Memory Summary (${stamp})`,
    '',
    `Sources: ${state.memoryFiles.size} memory file(s), ${state.knowledgeDocs.size} knowledge doc(s), ${state.sessions.size} session(s).`,
    `Deduplicated entries detected: ${duplicateLinesRemoved}.`,
    '',
    '## Key Long-Term Notes',
    ...(highlights.length ? highlights : ['- No long-term entries yet.']),
    '',
    '## Recent Session Highlights',
    ...(sessionLines.length ? sessionLines : ['- No recent sessions recorded.']),
    '',
  ].join('\n');

  const targetPath = 'consolidated_summary.md';
  let backupFile: string | undefined;

  if (opts?.commit) {
    const backupsDir = opts.backupsDir || MEMORY_BACKUPS_DIR;
    try {
      fs.mkdirSync(backupsDir, { recursive: true });
      const bname = `pre-consolidate-${Date.now()}.json`;
      fs.writeFileSync(path.join(backupsDir, bname), JSON.stringify(buildMemoryBackup(state), null, 2), 'utf8');
      backupFile = bname;
    } catch { /* ignore */ }

    state.memoryFiles.set(targetPath, {
      path: targetPath,
      name: targetPath,
      category: 'memory',
      title: 'Consolidated Memory Summary',
      content: summaryPreview,
      mtime: Math.floor(Date.now() / 1000),
      size: summaryPreview.length,
    });
  }

  return {
    committed: Boolean(opts?.commit),
    fileCount: state.memoryFiles.size,
    sessionCount: state.sessions.size,
    duplicateLinesRemoved,
    summaryPreview,
    targetPath,
    backupFile,
  };
}

export class EvolutionEngine {
  private readonly persistPath: string;
  private state: EvolutionSnapshot = {
    enabled: true,
    maxProposalsPerRun: 5,
    lastRunAt: null,
    proposals: [],
    logs: [],
  };

  constructor(persistPath = EVOLUTION_FILE) {
    this.persistPath = persistPath;
    this.load();
  }

  getSnapshot(): EvolutionSnapshot {
    return this.state;
  }

  setEnabled(enabled: boolean) {
    this.state.enabled = Boolean(enabled);
    this.log(`Self-evolution ${this.state.enabled ? 'enabled' : 'paused'} by user.`);
    this.save();
  }

  runReflection(
    store: CowAgentStoreState,
    extra?: { teamRuns?: TeamDelegationRun[] },
  ): { ok: boolean; created: EvolutionProposal[]; message: string } {
    if (!this.state.enabled) {
      return { ok: false, created: [], message: 'Self-evolution is currently disabled.' };
    }
    const created: EvolutionProposal[] = [];
    const now = Date.now();
    const existingTitles = new Set(this.state.proposals.filter((p) => p.status === 'pending').map((p) => p.title));

    const recentErrors = store.logs.filter((l) => /\[ERROR\]|\[WARN\]|failed|timeout|429/i.test(l)).slice(-40);
    const failedTasks = store.backgroundTasks.filter((t) => t.status === 'failed');
    const failedSchedRuns = store.schedulerRuns.filter((r) => r.status === 'failed');
    const mcpOffline = store.mcpServers.filter((s) => !s.disabled && s.status !== 'ready');
    const warnTeamRuns = (extra?.teamRuns || []).filter((r) => r.status === 'partial' || r.status === 'failed');

    const addProposal = (p: Omit<EvolutionProposal, 'id' | 'status' | 'version' | 'createdAt' | 'decidedAt'>) => {
      if (created.length >= this.state.maxProposalsPerRun) return;
      if (existingTitles.has(p.title)) return;
      if (SECURITY_POLICY_GUARD_RE.test(`${p.title} ${p.proposedChange}`)) {
        this.log(`Blocked unsafe proposal draft: ${p.title}`, 'warn');
        return;
      }
      const item: EvolutionProposal = {
        ...p,
        id: `evo_${crypto.randomBytes(3).toString('hex')}`,
        status: 'pending',
        version: this.state.proposals.length + 1,
        createdAt: now,
        decidedAt: null,
      };
      this.state.proposals.unshift(item);
      created.push(item);
      existingTitles.add(item.title);
    };

    if (recentErrors.length > 0) {
      addProposal({
        title: 'Add retry backoff guidance for recurring tool/model errors',
        category: 'reliability',
        rationale: `Observed ${recentErrors.length} recent warning/error log entries during execution.`,
        proposedChange: 'Consolidate recurring error patterns into a concise recovery note in MEMORY.md so agents switch strategies after 2 consecutive failures.',
        evidenceCount: recentErrors.length,
      });
    }

    if (failedTasks.length > 0 || failedSchedRuns.length > 0) {
      addProposal({
        title: 'Checkpoint earlier on multi-step background and scheduled tasks',
        category: 'workflow',
        rationale: `Detected ${failedTasks.length} failed background task(s) and ${failedSchedRuns.length} failed scheduler run(s).`,
        proposedChange: 'Break tasks longer than 3 steps into smaller verified milestones with explicit resume summaries.',
        evidenceCount: failedTasks.length + failedSchedRuns.length,
      });
    }

    if (mcpOffline.length > 0) {
      addProposal({
        title: 'Verify MCP server tokens and endpoints before dispatching device tasks',
        category: 'skill',
        rationale: `${mcpOffline.length} enabled MCP server(s) are currently not ready (${mcpOffline.map((s) => s.name).join(', ')}).`,
        proposedChange: 'Run a pre-flight MCP health check before agents invoke remote-device tools.',
        evidenceCount: mcpOffline.length,
      });
    }

    if (warnTeamRuns.length > 0) {
      addProposal({
        title: 'Tune subagent role selection for recurring partial team runs',
        category: 'prompt',
        rationale: `${warnTeamRuns.length} recent team delegation run(s) finished with warnings or failures.`,
        proposedChange: 'Add a focused pre-check step or narrower role subset before parallel delegation waves.',
        evidenceCount: warnTeamRuns.length,
      });
    }

    if (store.memoryFiles.size >= 3) {
      const totalChars = Array.from(store.memoryFiles.values()).reduce((acc, m) => acc + (m.content?.length || 0), 0);
      addProposal({
        title: 'Consolidate daily memory logs into concise summary',
        category: 'memory',
        rationale: `Memory store currently holds ${store.memoryFiles.size} files (${Math.round(totalChars / 1024)} KB).`,
        proposedChange: 'Run memory consolidation to deduplicate entries into consolidated_summary.md while preserving originals.',
        evidenceCount: store.memoryFiles.size,
      });
    }

    this.state.lastRunAt = now;
    this.log(`Reflection completed: generated ${created.length} reviewable proposal(s).`);
    this.save();
    return {
      ok: true,
      created,
      message: created.length
        ? `Generated ${created.length} proposal(s) for review. Security policies are never modified automatically.`
        : 'No new improvement proposals detected right now.',
    };
  }

  decideProposal(id: string, action: 'approve' | 'reject' | 'rollback', store: CowAgentStoreState): { ok: boolean; proposal?: EvolutionProposal; error?: string } {
    const p = this.state.proposals.find((x) => x.id === id);
    if (!p) return { ok: false, error: 'Proposal not found.' };
    const key = 'evolution_log.md';

    if (action === 'approve') {
      if (SECURITY_POLICY_GUARD_RE.test(`${p.title} ${p.proposedChange}`)) {
        return { ok: false, error: 'Security policy guard refused to apply this proposal.' };
      }
      const prev = store.memoryFiles.get(key);
      p.hadPreviousLog = Boolean(prev);
      p.backupContent = prev?.content ?? '';
      p.status = 'approved';
      p.decidedAt = Date.now();
      const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
      const line = `\n- [${stamp}] (v${p.version} ${p.category}) **${p.title}**: ${p.proposedChange}\n`;
      const nextContent = (prev?.content || '# Approved Evolution Log\n') + line;
      store.memoryFiles.set(key, {
        path: key,
        name: key,
        category: 'evolution',
        title: 'Evolution Log',
        content: nextContent,
        mtime: Math.floor(Date.now() / 1000),
        size: nextContent.length,
      });
      this.log(`Approved proposal v${p.version}: ${p.title}`);
    } else if (action === 'reject') {
      p.status = 'rejected';
      p.decidedAt = Date.now();
      this.log(`Rejected proposal v${p.version}: ${p.title}`);
    } else if (action === 'rollback') {
      if (p.hadPreviousLog === false) {
        store.memoryFiles.delete(key);
      } else if (typeof p.backupContent === 'string') {
        store.memoryFiles.set(key, {
          path: key,
          name: key,
          category: 'evolution',
          title: 'Evolution Log',
          content: p.backupContent,
          mtime: Math.floor(Date.now() / 1000),
          size: p.backupContent.length,
        });
      }
      p.status = 'rolled_back';
      p.decidedAt = Date.now();
      this.log(`Rolled back proposal v${p.version} and restored prior evolution log snapshot.`, 'warn');
    } else {
      return { ok: false, error: 'Invalid decision action.' };
    }
    this.save();
    return { ok: true, proposal: p };
  }

  private log(message: string, level: 'info' | 'warn' = 'info') {
    this.state.logs.unshift({ at: Date.now(), message, level });
    if (this.state.logs.length > 60) this.state.logs.length = 60;
  }

  private save() {
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      fs.writeFileSync(this.persistPath, JSON.stringify(this.state, null, 2), 'utf8');
    } catch { /* ignore */ }
  }

  private load() {
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const saved = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
      if (saved && typeof saved === 'object') {
        this.state = {
          enabled: typeof saved.enabled === 'boolean' ? saved.enabled : true,
          maxProposalsPerRun: Number(saved.maxProposalsPerRun || 5),
          lastRunAt: typeof saved.lastRunAt === 'number' ? saved.lastRunAt : null,
          proposals: Array.isArray(saved.proposals) ? saved.proposals.slice(0, 60) : [],
          logs: Array.isArray(saved.logs) ? saved.logs.slice(0, 60) : [],
        };
      }
    } catch { /* ignore */ }
  }
}
