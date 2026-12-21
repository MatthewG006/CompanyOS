// The agent drafts its own sign-off inline ("...useful? Matthew Sky
// Mountain Graphics The peak of creativity (786) 353-5194"), sometimes
// with commas/quotes between the parts. Every path that stores, previews,
// or sends an email runs the body through here so the signature always
// renders one part per line in Gmail's plain-text view.
const INLINE_SIGNATURE =
  /\s*Matthew[\s,]+Sky Mountain Graphics[\s,]+["“”']?The peak of creativity["“”']?[\s,]*\(786\)\s*353-5194[ \t]*\.?/i;
const SIGNATURE_LINES =
  "\n\nMatthew\nSky Mountain Graphics\nThe peak of creativity\n(786) 353-5194";

function unescapeNewlines(body: string) {
  return body.replace(/\r\n?/g, "\n").replace(/\\r\\n|\\n/g, "\n");
}

// Fix an already-stored body in place: line-break the signature and put a
// blank line before the postal-address/unsubscribe block, preserving
// everything else exactly. Idempotent.
export function normalizeEmailSignature(body: string) {
  return unescapeNewlines(body)
    .replace(INLINE_SIGNATURE, SIGNATURE_LINES)
    .replace(
      /(\(786\) 353-5194)\n(?=[^\n]+\nTo stop receiving these emails)/i,
      "$1\n\n",
    );
}

export function formatCompanyEmail(body: string, postalAddress: string) {
  const cleaned = unescapeNewlines(body)
    .trim()
    // Drop an existing address + unsubscribe footer, then any agent
    // sign-off, so re-formatting never duplicates either.
    .replace(
      /\n*[^\n]*\nTo stop receiving these emails, reply with [“"]unsubscribe[”"]\.?\s*$/i,
      "",
    )
    .replace(new RegExp(`${INLINE_SIGNATURE.source}\\s*$`, "i"), "")
    .trim();
  return `${cleaned}${SIGNATURE_LINES}\n\n${postalAddress}\nTo stop receiving these emails, reply with “unsubscribe”.`;
}
