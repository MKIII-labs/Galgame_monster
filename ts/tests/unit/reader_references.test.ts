/**
 * 参考文献解析单测：IEEE 条目字段、无编号作者-年份条目、
 * 以及 linkCitations 把正文 cites 链到条目 id。
 */
import { expect, test } from "bun:test";
import {
  linkCitations,
  parseReferences,
} from "../../apps/server/src/domain/reader_references.ts";

type Dict = Record<string, unknown>;

test("IEEE 条目解析作者、标题、出处、年份与 DOI", () => {
  const blocks: Dict[] = [
    {
      id: "r1", page: 9, kind: "ref",
      text: '[1] A. Author, B. Author, "A Great Title," Journal of Tests, 2020. doi:10.1234/abcd.5678.',
    },
  ];

  const { entries } = parseReferences(blocks);

  expect(entries.length).toBe(1);
  const entry = entries[0];
  expect(entry["id"]).toBe("ref-1");
  expect(entry["number"]).toBe(1);
  expect(entry["authors"]).toContain("A. Author");
  expect(entry["title"]).toBe("A Great Title");
  expect(entry["venue"]).toBe("Journal of Tests");
  expect(entry["year"]).toBe("2020");
  expect(entry["doi"]).toBe("10.1234/abcd.5678");
  expect(entry["confidence"]).toBe("high");
});

test("一个 ref 块里的多条 [n] 文献会被切开", () => {
  const blocks: Dict[] = [
    {
      id: "r2", page: 9, kind: "ref",
      text: '[1] A. X, "T1," V1, 2019. [2] B. Y, "T2," V2, 2021.',
    },
  ];

  const { entries } = parseReferences(blocks);

  expect(entries.length).toBe(2);
  expect(entries[0]["id"]).toBe("ref-1");
  expect(entries[0]["title"]).toBe("T1");
  expect(entries[1]["id"]).toBe("ref-2");
  expect(entries[1]["title"]).toBe("T2");
});

test("无编号作者-年份条目整块解析", () => {
  const blocks: Dict[] = [
    {
      id: "r3", page: 10, kind: "ref",
      text: "Smith, J. (2018). A Study of Things. Journal of Stuff.",
    },
  ];

  const { entries } = parseReferences(blocks);

  expect(entries.length).toBe(1);
  const entry = entries[0];
  expect(entry["id"]).toBe("ref-0");
  expect(entry["number"]).toBeNull();
  expect(entry["authors"]).toBe("Smith, J.");
  expect(entry["title"]).toBe("A Study of Things");
  expect(entry["venue"]).toBe("Journal of Stuff");
  expect(entry["year"]).toBe("2018");
  expect(entry["confidence"]).toBe("high");
});

test("linkCitations 把 [1] 链到 entry id 并按引用次数排序", () => {
  const references = parseReferences([
    {
      id: "r", page: 9, kind: "ref",
      text: '[1] A. Author, "Title," Venue, 2020. doi:10.1234/abcd.5678',
    },
  ]);
  const blocks: Dict[] = [
    { id: "p1", kind: "text", text: "See [1].", cites: [1] },
    { id: "p2", kind: "text", text: "Also [1].", cites: [1] },
    { id: "p3", kind: "text", text: "Unknown [99].", cites: [99] },
  ];

  const linked = linkCitations(blocks, references);

  expect(blocks[0]["cite_ids"]).toEqual(["ref-1"]);
  expect(blocks[1]["cite_ids"]).toEqual(["ref-1"]);
  expect(blocks[2]["cite_ids"]).toEqual([]);

  expect(linked.entries).toBe(references.entries);
  expect(linked.cited.length).toBe(1);
  expect(linked.cited[0]["number"]).toBe(1);
  expect(linked.cited[0]["count"]).toBe(2);
  expect(linked.cited[0]["id"]).toBe("ref-1");
});
