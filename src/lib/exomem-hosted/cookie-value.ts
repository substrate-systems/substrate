/**
 * The value of one cookie in a request's header, or null. An empty value counts as
 * absent. Pure and free of session imports on purpose: the modules that read cookies
 * are the ones a test mocks wholesale, and a mock must never take the parser with them.
 */
export function cookieValue(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim() || null;
    }
  }
  return null;
}
