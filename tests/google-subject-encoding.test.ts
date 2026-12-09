import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeSubjectHeader } from "../lib/integrations/mime.ts";

function decodeEncodedWords(header: string): string {
  return header
    .split("\r\n ")
    .map((word) => {
      const match = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(word);
      assert.ok(match, `not an encoded-word: ${word}`);
      return Buffer.from(match[1], "base64").toString("utf8");
    })
    .join("");
}

test("plain ASCII subjects pass through unchanged", () => {
  assert.equal(encodeSubjectHeader("Shop content and design"), "Shop content and design");
  assert.equal(encodeSubjectHeader("Graphics for the 1924 fire truck exhibit"), "Graphics for the 1924 fire truck exhibit");
  assert.equal(encodeSubjectHeader(""), "");
});

test("subjects with an en dash or curly apostrophe become encoded-words that round-trip", () => {
  for (const subject of ["Graphics for the 2026–27 season", "A small idea for Coral Castle’s contact page"]) {
    const header = encodeSubjectHeader(subject);
    assert.ok(!/[^\x20-\x7E]/.test(header.replaceAll("\r\n ", "")), "header must be pure ASCII once folded");
    assert.equal(decodeEncodedWords(header), subject);
  }
});

test("long non-ASCII subjects split into encoded-words of at most 75 characters", () => {
  const subject = "Réunion d’équipe — café ☕ et croissants pour tout le monde, à très bientôt les amis";
  const header = encodeSubjectHeader(subject);
  const words = header.split("\r\n ");
  assert.ok(words.length > 1, "expected the long subject to fold into multiple encoded-words");
  for (const word of words) assert.ok(word.length <= 75, `encoded-word too long: ${word.length}`);
  assert.equal(decodeEncodedWords(header), subject);
});
