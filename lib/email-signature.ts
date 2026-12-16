export function formatCompanyEmail(body: string, postalAddress: string) {
  const cleaned = body.trim()
    .replace(/\s*Matthew\s+Sky Mountain Graphics\s+The peak of creativity\s*\(786\)\s*353-5194\s*$/i, "")
    .trim();
  return `${cleaned}\n\nMatthew\nSky Mountain Graphics\nThe peak of creativity\n(786) 353-5194\n${postalAddress}\nTo stop receiving these emails, reply with “unsubscribe”.`;
}
