import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ supabaseAdmin: vi.fn(), create: vi.fn() }));

vi.mock("./supabase", () => ({ supabaseAdmin: mocks.supabaseAdmin }));
vi.mock("openai", () => ({
  default: class MockOpenAI {
    embeddings = { create: mocks.create };
  },
}));

import { chunkMarkdown, hashContent, ingestDocument, recordRetrievedChunks, retrieveContext, type RetrievedChunk } from "./kb";

const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const originalKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

const chunk: RetrievedChunk = {
  chunk_id: "chunk-1",
  document_id: "document-1",
  text: "Restart the unhealthy worker.",
  similarity: 0.91,
  document_title: "Worker runbook",
  document_kind: "runbook",
  source_path: "runbooks/worker.md",
};

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";
  mocks.supabaseAdmin.mockReset();
});

afterEach(() => {
  if (originalUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  else process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
  if (originalKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  else process.env.SUPABASE_SERVICE_ROLE_KEY = originalKey;
});

function mockInsert(result: { error: unknown }) {
  const abortSignal = vi.fn();
  const query = Object.assign(Promise.resolve(result), { abortSignal });
  const insert = vi.fn(() => query);
  const from = vi.fn(() => ({ insert }));
  mocks.supabaseAdmin.mockReturnValue({ from });
  return { abortSignal, from, insert };
}

describe("recordRetrievedChunks", () => {
  it("writes ranked audit rows and propagates cancellation", async () => {
    const signal = new AbortController().signal;
    const { abortSignal, from, insert } = mockInsert({ error: null });

    await recordRetrievedChunks("analysis-1", [chunk], { abortSignal: signal });

    expect(from).toHaveBeenCalledWith("analysis_kb_chunks");
    expect(insert).toHaveBeenCalledWith([{
      analysis_id: "analysis-1",
      chunk_id: "chunk-1",
      similarity: 0.91,
      rank: 0,
    }]);
    expect(abortSignal).toHaveBeenCalledWith(signal);
  });

  it("surfaces audit write failures to the caller", async () => {
    const error = new Error("database unavailable");
    mockInsert({ error });

    await expect(recordRetrievedChunks("analysis-1", [chunk])).rejects.toBe(error);
  });

  it("propagates cancellation before opening a database client", async () => {
    const controller = new AbortController();
    controller.abort(new Error("audit cancelled"));

    await expect(recordRetrievedChunks("analysis-1", [chunk], { abortSignal: controller.signal }))
      .rejects.toThrow("audit cancelled");
    expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
  });

  it("does not open a database client when there are no chunks", async () => {
    await expect(recordRetrievedChunks("analysis-1", [])).resolves.toBeUndefined();
    expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
  });
});

describe("retrieveContext", () => {
  it("propagates cancellation before opening a database client", async () => {
    const controller = new AbortController();
    controller.abort(new Error("search cancelled"));

    await expect(retrieveContext("worker queue", { abortSignal: controller.signal }))
      .rejects.toThrow("search cancelled");
    expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
  });
});

describe("ingestDocument", () => {
  const input = {
    source_path: "runbooks/worker.md",
    kind: "runbook" as const,
    raw_text: "Restart the unhealthy worker after checking the queue depth.",
  };

  it("stops when the existing-document lookup fails", async () => {
    const error = new Error("lookup unavailable");
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error });
    const eq = vi.fn(() => ({ maybeSingle }));
    const select = vi.fn(() => ({ eq }));
    mocks.supabaseAdmin.mockReturnValue({
      from: vi.fn(() => ({ select })),
    });

    await expect(ingestDocument(input)).rejects.toBe(error);
  });

  it("stops when old chunks cannot be deleted", async () => {
    const error = new Error("chunk delete unavailable");
    const maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    const selectExisting = vi.fn(() => ({
      eq: vi.fn(() => ({ maybeSingle })),
    }));
    const single = vi.fn().mockResolvedValue({ data: { id: "document-1" }, error: null });
    const upsert = vi.fn(() => ({
      select: vi.fn(() => ({ single })),
    }));
    const deleteChunks = vi.fn(() => ({
      eq: vi.fn().mockResolvedValue({ error }),
    }));
    mocks.supabaseAdmin.mockReturnValue({
      from: vi.fn((table: string) => table === "kb_documents"
        ? { select: selectExisting, upsert }
        : { delete: deleteChunks }),
    });

    await expect(ingestDocument(input)).rejects.toBe(error);
  });

  // Just enough of the Supabase client to run a whole ingest against two in-memory tables.
  function fakeDatabase(options: { existing?: { id: string; content_hash: string }; unembedded?: boolean; insertError?: Error } = {}) {
    const hashes: string[] = [];
    const inserted: Array<{ text: string; embedding: unknown }> = [];
    const documents = {
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: options.existing ?? null, error: null }) }) }),
      upsert: (row: { content_hash: string }) => {
        hashes.push(row.content_hash);
        return { select: () => ({ single: async () => ({ data: { id: "document-1" }, error: null }) }) };
      },
      update: (row: { content_hash: string }) => ({ eq: async () => { hashes.push(row.content_hash); return { error: null }; } }),
    };
    const chunks = {
      select: () => ({ eq: () => ({ is: () => ({ limit: async () => ({ data: options.unembedded ? [{ id: "chunk-1" }] : [], error: null }) }) }) }),
      delete: () => ({ eq: async () => ({ error: null }) }),
      insert: async (rows: typeof inserted) => {
        if (options.insertError) return { error: options.insertError };
        inserted.push(...rows);
        return { error: null };
      },
    };
    mocks.supabaseAdmin.mockReturnValue({ from: (table: string) => (table === "kb_documents" ? documents : chunks) });
    return { hashes, inserted };
  }
  const hash = hashContent(input.raw_text);

  it("stores the final hash only after the chunks", async () => {
    const { hashes, inserted } = fakeDatabase();

    await expect(ingestDocument(input)).resolves.toMatchObject({ chunks_written: 1, skipped: false });
    expect(hashes).toEqual([`pending:${hash}`, hash]);
    expect(inserted).toHaveLength(1);
  });

  it("does not mark a document as ingested when its chunks could not be stored", async () => {
    const insertError = new Error("chunk insert unavailable");
    const { hashes } = fakeDatabase({ insertError });

    await expect(ingestDocument(input)).rejects.toBe(insertError);
    expect(hashes).toEqual([`pending:${hash}`]);
  });

  describe("with an embedding provider", () => {
    beforeEach(() => {
      process.env.OPENAI_API_KEY = "test-key";
      mocks.create.mockReset();
      mocks.create.mockResolvedValue({ data: [{ index: 0, embedding: [0.5] }] });
    });
    afterEach(() => { delete process.env.OPENAI_API_KEY; });

    it("skips an unchanged document whose chunks all have embeddings", async () => {
      fakeDatabase({ existing: { id: "document-1", content_hash: hash } });

      await expect(ingestDocument(input)).resolves.toMatchObject({ skipped: true });
      expect(mocks.create).not.toHaveBeenCalled();
    });

    it("embeds an unchanged document that was stored without embeddings", async () => {
      const { inserted } = fakeDatabase({ existing: { id: "document-1", content_hash: hash }, unembedded: true });

      await expect(ingestDocument(input)).resolves.toMatchObject({ skipped: false, chunks_without_embedding: 0 });
      expect(inserted[0].embedding).toEqual([0.5]);
    });
  });
});

describe("chunkMarkdown", () => {
  it("does not end a long paragraph with a chunk that only repeats the overlap", () => {
    const text = Array.from({ length: 2_800 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    const chunks = chunkMarkdown(text);

    expect(chunks.map((c) => c.length)).toEqual([1_500, 1_450]);
    expect(chunks[0] + chunks[1].slice(150)).toBe(text);
  });
});
