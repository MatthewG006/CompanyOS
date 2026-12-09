// Header-encoding helpers for outbound mail. Kept dependency-free so the
// pure functions can be unit-tested without loading the Google adapter.

export function encodeSubjectHeader(subject: string): string {
  // Plain printable ASCII is safe in a raw header. Anything else (en dashes,
  // curly quotes, accented letters) must go out as RFC 2047 encoded-words or
  // mail clients misread the UTF-8 bytes as Latin-1 and show mojibake.
  if (/^[\x20-\x7E]*$/.test(subject)) return subject;
  // Each encoded-word stays under the 75-character limit: at most 45 bytes of
  // UTF-8 per word (60 base64 characters plus the 12-character wrapper),
  // split only between characters so multi-byte sequences stay intact.
  const words: string[] = [];
  let chunk = "";
  let chunkBytes = 0;
  for (const character of subject) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (chunk && chunkBytes + bytes > 45) {
      words.push(chunk);
      chunk = "";
      chunkBytes = 0;
    }
    chunk += character;
    chunkBytes += bytes;
  }
  if (chunk) words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word, "utf8").toString("base64")}?=`).join("\r\n ");
}
