const HTTP_SCHEME = "https?:";
const NETWORK_PATH = String.raw`[/\\]{2}`;
const HTTP_ADDRESS = new RegExp(
  String.raw`(?:^|[^\p{L}\p{N}+._-])${HTTP_SCHEME}\S|${HTTP_SCHEME}[\t\n\r]*${NETWORK_PATH}`,
  "iu"
);
const WEB_DESTINATION = new RegExp(`^(?:${HTTP_SCHEME}|${NETWORK_PATH})`, "i");

export function homePasteHasWebAddress(text: string): boolean {
  // A shorthand URI needs a token boundary. An explicit network path also works across a break.
  return HTTP_ADDRESS.test(text);
}

export function homePasteHasWebDestination(destination: string): boolean {
  // Browsers ignore tabs and line breaks in URL targets and treat backslashes as URL separators.
  return WEB_DESTINATION.test(destination.replace(/[\t\n\r]/g, "").trimStart());
}
