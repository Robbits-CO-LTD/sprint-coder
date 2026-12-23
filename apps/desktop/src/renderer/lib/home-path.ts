/**
 * Shows a path under the user's home folder as `~/…` (macOS, Linux and Windows home layouts, the
 * Windows one written with either separator or as a shell on Windows writes it, `/c/Users/…`).
 */
export function abbreviateHomePath(path: string): string {
  return path
    .replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
    .replace(/^(?:[A-Za-z]:|(?:\/mnt)?\/[A-Za-z](?=\/))[\\/]Users[\\/][^\\/]+(?=[\\/]|$)/i, '~');
}

// A home folder somewhere inside a longer text. The Windows form names a drive; `/Users/…` and
// `/home/…` count only where a path begins, so that the same words inside a URL are left alone.
const HOME_START = String.raw`(?:(?<![A-Za-z]{2})[A-Za-z]:(?:\\{1,2}|/)Users(?:\\{1,2}|/)|(?<![\w.~/\\-])(?:(?:/mnt)?/[A-Za-z])?/(?:Users|home)/)`;
// A user name with spaces is only told apart from what follows it inside quotes.
const QUOTED_HOME = new RegExp(String.raw`(?<=["'])${HOME_START}[^\\/"'\r\n]+(?=[\\/"'])`, 'giu');
const BARE_HOME = new RegExp(String.raw`${HOME_START}[^\\/\s"';&|<>()\x60]+`, 'giu');

/** `abbreviateHomePath` for every path inside a text such as a command line. For display only. */
export function abbreviateHomePathsIn(text: string): string {
  const shorten = (home: string): string => {
    const short = abbreviateHomePath(home.replaceAll('\\\\', '\\'));
    return short === '~' ? short : home;
  };
  return text.replace(QUOTED_HOME, shorten).replace(BARE_HOME, shorten);
}
