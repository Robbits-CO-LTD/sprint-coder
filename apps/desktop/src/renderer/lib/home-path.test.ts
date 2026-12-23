import { describe, expect, it } from 'vitest';
import { abbreviateHomePathsIn, abbreviateHomePathsInArgument } from './home-path';

describe('abbreviateHomePathsIn', () => {
  it('keeps the character that separates a volume or an option from the home folder', () => {
    for (const [from, to] of [
      ['docker run -v /home/alice:/app image', 'docker run -v ~:/app image'],
      ['docker run -v "/home/alice:/app" image', 'docker run -v "~:/app" image'],
      ["docker run -v '/Users/alice:/app:ro' image", "docker run -v '~:/app:ro' image"],
      ['docker run -v C:\\Users\\alice:/app image', 'docker run -v ~:/app image'],
      ['docker run -v "C:\\Users\\Jane Doe:/app" image', 'docker run -v "~:/app" image'],
      ['--mount source=/home/alice,target=/app', '--mount source=~,target=/app'],
      ['--mount "source=/home/alice,target=/app"', '--mount "source=~,target=/app"'],
      ['cat "C:/Users/Doe, Jane/a.txt"', 'cat "~/a.txt"'],
    ])
      expect(abbreviateHomePathsIn(from!)).toBe(to);
  });
});

describe('abbreviateHomePathsInArgument', () => {
  it('takes a name with spaces where the path is the whole argument or option value', () => {
    for (const [from, to] of [
      ['--config=C:/Users/Jane Doe/project/config.json', '--config=~/project/config.json'],
      ['C:\\Users\\Jane Doe\\project', '~\\project'],
      ['C:/Users/Jane Doe', '~'],
      ['--config=/home/alice/a.json', '--config=~/a.json'],
      ['/home/alice:/app', '~:/app'],
    ])
      expect(abbreviateHomePathsInArgument(from!)).toBe(to);
  });

  it('does not take the rest of a command line written in one argument for the name', () => {
    expect(abbreviateHomePathsInArgument('C:\\Users\\bob dir /b')).toBe('~ dir /b');
    expect(abbreviateHomePathsInArgument('C:\\Users\\bob && type a\\b')).toBe('~ && type a\\b');
    expect(abbreviateHomePathsInArgument('/home/bob ls /tmp')).toBe('~ ls /tmp');
  });
});
