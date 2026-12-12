const HTTP_SCHEME = "https?:";
const HTTP_ADDRESS = new RegExp(`${HTTP_SCHEME}\\S`, "i");
const WEB_DESTINATION = new RegExp(`^(?:${HTTP_SCHEME}|//)`, "i");

function stripUrlSeparators(text: string): string {
  return text.replace(/[\t\n\r]/g, "");
}

export function homePasteHasWebAddress(text: string): boolean {
  // A scheme label followed by spaces can be prose. Browsers ignore tabs and line breaks.
  return HTTP_ADDRESS.test(stripUrlSeparators(text));
}

export function homePasteHasWebDestination(destination: string): boolean {
  // An explicit Markdown destination can contain a scheme with no following characters.
  return WEB_DESTINATION.test(stripUrlSeparators(destination).trimStart());
}
