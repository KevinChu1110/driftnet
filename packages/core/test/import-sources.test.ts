import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { IMPORT_FORMATS, parseImport } from "../src/index.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/import/${name}`, import.meta.url), "utf8");

test("Pocket export (ril_export.html): both sections, tags ignored, dates kept", () => {
  const { format, entries } = parseImport(fixture("ril_export.html"));
  assert.equal(format, "pocket");
  assert.deepEqual(
    entries.map((e) => [e.url, e.title, e.addedAt]),
    [
      ["https://pocket.example/a", "Pocket A", "2020-09-13T12:26:40.000Z"],
      ["https://pocket.example/b", "Pocket B", "2020-09-13T12:28:20.000Z"],
    ],
  );
});

test("Omnivore JSON: detected by slug + savedAt, deleted articles dropped, saved date kept", () => {
  const { format, entries } = parseImport(fixture("omnivore.json"));
  assert.equal(format, "omnivore");
  assert.deepEqual(entries, [
    { url: "https://omni.example/first", title: "First article", addedAt: "2023-04-05T06:07:08.000Z" },
    { url: "https://omni.example/third", title: "Third", addedAt: "2023-04-07T06:07:08.000Z" },
  ]);
  // Without the Omnivore fields it stays a plain JSON list; naming the format works too.
  assert.equal(parseImport('[{"url":"https://x.example/1"}]').format, "json");
  assert.equal(parseImport(fixture("omnivore.json"), "omnivore").entries.length, 2);
});

test("Raindrop CSV: folder path, note and date", () => {
  const { format, entries } = parseImport(fixture("raindrop.csv"));
  assert.equal(format, "raindrop");
  assert.deepEqual(entries[0], { url: "https://rd.example/1", title: "Rain one", note: "my note", folderPath: ["Tools/AI"], addedAt: "2022-03-04T05:06:07.000Z" });
  assert.equal(entries.length, 2);
});

test("browser bookmarks HTML: the bookmarks bar itself is not a folder", () => {
  const { format, entries } = parseImport(fixture("bookmarks.html"));
  assert.equal(format, "html");
  assert.deepEqual(
    entries.map((e) => [e.url, e.folderPath]),
    [["https://bm.example/1", ["Dev"]]],
  );
});

test("Readwise Reader CSV: detected by its columns, URL and Saved date read", () => {
  const { format, entries } = parseImport(fixture("readwise.csv"));
  assert.equal(format, "readwise");
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.url, "https://rw.example/one");
  assert.equal(entries[0]!.title, "Reader, one");
  assert.ok(entries[0]!.addedAt?.startsWith("2023-05-01") || entries[0]!.addedAt?.startsWith("2023-05-02"), `date ${entries[0]!.addedAt}`);
  assert.ok(IMPORT_FORMATS.includes("readwise") && IMPORT_FORMATS.includes("omnivore"));
  // The highlights export has no URL column: nothing to import rather than a wrong guess.
  assert.deepEqual(parseImport("Highlight,Book Title,Book Author,Note\nx,y,z,w", "readwise").entries, []);
});
