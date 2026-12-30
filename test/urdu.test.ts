import { readdirSync, readFileSync } from "node:fs";
import { missingUrdu } from "karobar-core/testing";
import { expect, it } from "vitest";
import { labels, urdu } from "../src/web/urdu.ts";

it("has Urdu for every phrase on screen, and for everything the server answers with", () => {
  const files = ["src", "src/web"].flatMap((dir) => readdirSync(dir).filter((f) => /\.tsx?$/.test(f) && f !== "urdu.ts").map((f) => `${dir}/${f}`));
  expect(missingUrdu(files, urdu)).toEqual([]);
  // What a draft is called, and what the database itself refuses.
  const read = (file: string) => readFileSync(file, "utf8");
  const named = files.flatMap((f) => [...read(f).matchAll(/what: "([^"]+)"/g)].map((m) => m[1]!));
  const refused = [...read("migrations/0001_clinic.sql").matchAll(/raise exception '((?:[^']|'')+)' using errcode = 'KB409'/g)].map((m) => m[1]!.replaceAll("''", "'"));
  expect([named.length > 4, refused.length]).toEqual([true, 1]);
  expect([...named, ...refused].filter((text) => !urdu[text])).toEqual([]);
  expect(Object.keys(labels).filter((key) => !urdu[key])).toEqual([]);
});
