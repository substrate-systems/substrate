/**
 * The subject of every email that carries a sign-in code. The code leads it, so a notification
 * shows the code and the mail apps' own code detection finds it. The code step on the page draws
 * the same subject, with the digits hidden, so the person knows which email to look for.
 */
export function signInCodeSubject(code: string): string {
  return `${code} is your Evermatter code`;
}
