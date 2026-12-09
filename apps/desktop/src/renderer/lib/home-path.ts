/** Shows a path under the user's home folder as `~/…` (macOS, Linux and Windows home layouts). */
export function abbreviateHomePath(path: string): string {
  return path
    .replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, '~');
}
