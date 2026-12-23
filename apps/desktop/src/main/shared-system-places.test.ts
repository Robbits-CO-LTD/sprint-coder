import { describe, expect, it } from 'vitest';
import { isSharedSystemPath, type SharedPlaceHost } from './shared-system-places';

const windows: SharedPlaceHost = {
  platform: 'win32',
  env: {
    SystemDrive: 'C:',
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  },
  home: 'C:\\Users\\me',
  realpath: (path) => path,
};
const mac: SharedPlaceHost = {
  platform: 'darwin',
  env: {},
  home: '/Users/me',
  realpath: (path) => path,
};
const FILE = { kind: 'file', mode: 0o100644 } as const;
const FOLDER = { kind: 'directory', mode: 0o040755 } as const;

describe('isSharedSystemPath on Windows', () => {
  it.each([
    ['C:\\Program Files', FOLDER],
    ['C:\\Program Files\\nodejs', FOLDER],
    ['c:\\program files\\NODEJS\\node_modules\\npm\\package.json', FILE],
    ['C:\\Program Files\\nodejs\\node_modules\\npm\\node_modules\\.bin', FOLDER],
    ['C:\\Program Files (x86)\\Microsoft Visual Studio\\2022\\BuildTools', FOLDER],
    // Deep inside a program these are ordinary names.
    ['C:\\Program Files\\Python312\\Lib\\site-packages\\pip\\config\\x.py', FILE],
    ['C:\\Program Files\\Python312\\Lib\\site-packages\\pip\\setup.cfg', FILE],
    ['C:\\Program Files\\nodejs\\node_modules\\npm\\lib\\utils\\config.js', FILE],
    ['C:\\Program Files\\nodejs\\node_modules\\npm\\lib\\utils\\auth.js', FILE],
    ['C:\\Program Files\\nodejs\\README.md', FILE],
    ['C:\\Windows', FOLDER],
    ['C:\\Windows\\Fonts', FOLDER],
    ['C:\\Windows\\System32', FOLDER],
    ['C:\\Windows\\System32\\license.rtf', FILE],
    ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules', FOLDER],
    ['C:\\ProgramData\\chocolatey\\bin', FOLDER],
  ])('opens %s', (path, target) => {
    expect(isSharedSystemPath(path, target, windows)).toBe(true);
  });

  it.each([
    // Secrets sit beside harmless files here.
    ['C:\\ProgramData', FOLDER],
    ['C:\\ProgramData\\ssh\\sshd_config', FILE],
    ['C:\\ProgramData\\chocolatey', FOLDER],
    ['C:\\Windows\\setupact.log', FILE],
    ['C:\\Windows\\Panther\\setup.txt', FILE],
    ['C:\\Windows\\Temp', FOLDER],
    ['C:\\Windows\\ServiceProfiles\\LocalService', FOLDER],
    ['C:\\Windows\\System32\\config', FOLDER],
    ['C:\\Windows\\System32\\Sysprep', FOLDER],
    ['C:\\Windows\\System32\\Tasks\\backup', FILE],
    ['C:\\Windows\\System32\\inetsrv\\config', FOLDER],
    ['C:\\Windows\\System32\\drivers\\etc\\hosts', FILE],
    ['C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\Config', FOLDER],
    // Settings, records and secrets a program keeps beside itself.
    ['C:\\Program Files (x86)\\Steam\\config\\loginusers.vdf', FILE],
    ['C:\\Program Files (x86)\\Steam\\userdata', FOLDER],
    ['C:\\Program Files\\PostgreSQL\\16\\data\\pg_hba.conf', FILE],
    ['C:\\Program Files\\Git\\etc\\gitconfig', FILE],
    ['C:\\Program Files\\Sunshine\\config\\credentials', FOLDER],
    ['C:\\Program Files\\App\\a\\b\\c\\secrets\\one.txt', FILE],
    ['C:\\Program Files\\App\\a\\b\\c\\host_key', FILE],
    ['C:\\Program Files\\App\\passwords.txt', FILE],
    ['C:\\Program Files\\App\\api-keys.txt', FILE],
    ['C:\\Program Files\\App\\site\\web.config', FILE],
    ['C:\\Program Files\\App\\office.ovpn', FILE],
    // A password no content check can tell from other text.
    ['C:\\Program Files\\OpenVPN\\config-auto', FOLDER],
    ['C:\\Program Files\\OpenVPN\\config-auto\\up.txt', FILE],
    ['C:\\Program Files\\App\\a\\b\\c\\d\\auth.txt', FILE],
    ['C:\\Program Files\\App\\pass.txt', FILE],
    ['C:\\Program Files\\App\\パスワード.txt', FILE],
    ['C:\\Program Files\\PostgreSQL\\pgpass.txt', FILE],
    ['C:\\Program Files\\Zabbix Agent\\zabbix_agentd.psk', FILE],
    ['C:\\Program Files\\MySQL\\MySQL Server 8.0\\my.ini', FILE],
    ['C:\\Program Files\\App\\appsettings.Production.json', FILE],
    ['C:\\Program Files\\App\\App.exe.config', FILE],
    ['C:\\Program Files\\FileZilla Server\\FileZilla Server.xml', FILE],
    ['C:\\Program Files\\cloudflared\\0f6d1c2e-1111-2222-3333-444455556666.json', FILE],
    ['C:\\Program Files\\Splunk\\var', FOLDER],
    ['C:\\Program Files\\App\\.git\\HEAD', FILE],
    ['C:\\Program Files\\App\\.vault\\x', FILE],
    // Not the real place, or not a resolved spelling of it.
    ['C:\\Program Files Backup\\App', FOLDER],
    ['C:\\Program Files\\..\\Users\\me\\x.txt', FILE],
    ['C:\\Program Files/App/x.txt', FILE],
    ['C:\\PROGRA~1\\App', FOLDER],
    ['C:\\Program Files\\APPDAT~1\\x.txt', FILE],
    ['C:\\Program Files\\App\\x.txt:hidden', FILE],
    ['C:\\Program Files\\App \\x.txt', FILE],
    ['\\\\?\\C:\\Program Files\\App', FOLDER],
    ['\\\\.\\C:\\Program Files\\App', FOLDER],
    ['\\\\localhost\\C$\\Program Files\\App', FOLDER],
    ['\\\\server\\Program Files\\App', FOLDER],
    ['D:\\Program Files\\App', FOLDER],
    ['Program Files\\App', FOLDER],
    ['C:\\Users\\other\\notes.txt', FILE],
  ])('keeps the card for %s', (path, target) => {
    expect(isSharedSystemPath(path, target, windows)).toBe(false);
  });

  it('trusts no variable and no link to say what a system place is', () => {
    const path = 'C:\\Users\\other\\App\\notes.txt';
    const env = {
      ...windows.env,
      ProgramFiles: 'C:\\Users\\other',
      SystemRoot: 'C:\\Users\\other',
    };
    expect(isSharedSystemPath(path, FILE, { ...windows, env })).toBe(false);
    expect(
      isSharedSystemPath(path, FILE, { ...windows, env: { SystemDrive: 'C:\\Users\\other' } }),
    ).toBe(false);
    // The folder of the right name is itself a link to elsewhere, or cannot be resolved.
    const moved = { ...windows, realpath: () => 'D:\\elsewhere' };
    expect(isSharedSystemPath('C:\\Program Files\\App', FOLDER, moved)).toBe(false);
    const unknown = {
      ...windows,
      realpath: () => {
        throw new Error('EPERM');
      },
    };
    expect(isSharedSystemPath('C:\\Program Files\\App', FOLDER, unknown)).toBe(false);
    // An account whose own folder is inside a system place.
    const service = { ...windows, home: 'C:\\Program Files\\Service' };
    expect(isSharedSystemPath('C:\\Program Files\\Service\\a.txt', FILE, service)).toBe(false);
  });

  it('opens Program Files on the drive Windows names', () => {
    const env = { ...windows.env, ProgramFiles: 'D:\\Program Files' };
    expect(isSharedSystemPath('D:\\Program Files\\App', FOLDER, { ...windows, env })).toBe(true);
  });
});

describe('isSharedSystemPath on macOS', () => {
  it.each([
    ['/Library', FOLDER],
    ['/Library/Frameworks/Python.framework/Versions', FOLDER],
    ['/Library/Developer/CommandLineTools/usr/include/stdio.h', FILE],
    ['/System/Volumes/Data/Library/Java/JavaVirtualMachines', FOLDER],
    ['/System/Library/CoreServices/SystemVersion.plist', FILE],
  ])('opens %s', (path, target) => {
    expect(isSharedSystemPath(path, target, mac)).toBe(true);
  });

  it.each([
    ['/etc', FOLDER],
    ['/private/etc/hosts', FILE],
    ['/Library/Keychains', FOLDER],
    ['/Library/Application Support', FOLDER],
    ['/Library/Preferences/com.example.plist', FILE],
    ['/Library/LaunchDaemons/com.example.plist', FILE],
    ['/Library/Logs', FOLDER],
    ['/System/Library/Keychains', FOLDER],
    ['/System/Volumes', FOLDER],
    ['/System/Volumes/Data/Users/other/notes.txt', FILE],
    ['/System/Volumes/Data/private/etc/hosts', FILE],
    ['/library/Frameworks', FOLDER],
    ['/Users/me/Library/Fonts', FOLDER],
    // Not readable by other accounts.
    ['/Library/Developer/PrivateNotes', { kind: 'directory', mode: 0o040700 }],
    ['/Library/Frameworks/x.txt', { kind: 'file', mode: 0o100640 }],
  ] as const)('keeps the card for %s', (path, target) => {
    expect(isSharedSystemPath(path, target, mac)).toBe(false);
  });
});

it('opens nothing on Linux', () => {
  const linux = { ...mac, platform: 'linux' as const, home: '/home/me' };
  for (const path of ['/etc', '/usr/bin', '/Library', '/System/Library', '/opt/tool'])
    expect(isSharedSystemPath(path, FOLDER, linux), path).toBe(false);
});
