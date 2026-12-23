import { FileMemoryStore } from "@future-agi/omega-memory";

export interface Notes {
  add(rule: string, outcome: string): Promise<void>;
  forRule(rule: string): Promise<string[]>;
}

/** Per-rule outcome notes in omega-memory, fed into later fix briefs. */
export function createNotes(path: string): Notes {
  const store = new FileMemoryStore(path);
  return {
    async add(rule, outcome) {
      await store.put({ scope: "global", kind: "episodic", content: outcome.slice(0, 300), tags: [rule], importance: 0.5 });
    },
    async forRule(rule) {
      const records = await store.list();
      return records
        .filter((record) => record.tags.includes(rule))
        .slice(-3)
        .map((record) => record.content);
    }
  };
}
