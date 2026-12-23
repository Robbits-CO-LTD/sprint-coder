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
// The name also ends at `:` (`docker -v /home/a:/app`) and before the next `,key=` of an option:
// what separates the parts of a command is kept.
const QUOTED_HOME = new RegExp(
  String.raw`(?<=["'])${HOME_START}(?:(?!,[\w-]+=)[^\\/"':\r\n])+(?=[\\/"':]|,[\w-]+=)`,
  'giu',
);
const BARE_HOME = new RegExp(String.raw`${HOME_START}[^\\/\s"':,;&|<>()\x60]+`, 'giu');
// A path that starts an argument, or an option's value, needs no quotes to hold spaces. A word
// that starts with `-` or a separator of commands ends the name instead.
const NAME_WORD = String.raw`[^\\/\s"':;&|<>\x60]`;
const ARGUMENT_HOME = new RegExp(
  String.raw`^((?:--?[\w.-]+=)?)(${HOME_START}${NAME_WORD}+(?:[ \u3000](?!-)${NAME_WORD}+){0,3})(?=[\\/]|$)`,
  'iu',
);

function shorten(home: string): string {
  const short = abbreviateHomePath(home.replaceAll('\\\\', '\\'));
  return short === '~' ? short : home;
}

/** `abbreviateHomePath` for every path inside a text such as a command line. For display only. */
export function abbreviateHomePathsIn(text: string): string {
  return text.replace(QUOTED_HOME, shorten).replace(BARE_HOME, shorten);
}

/** The same for one argument of a command, which is a whole without quotes around it. */
export function abbreviateHomePathsInArgument(argument: string): string {
  return abbreviateHomePathsIn(
    argument.replace(
      ARGUMENT_HOME,
      (_, option: string, home: string) => `${option}${shorten(home)}`,
    ),
  );
}
