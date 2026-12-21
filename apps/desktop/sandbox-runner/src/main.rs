use serde::Serialize;
use std::path::Path;
use std::process::ExitCode;

#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::fs;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::process::Command;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(target_os = "linux")]
use std::io::{self, Seek, Write};
#[cfg(target_os = "linux")]
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd};
#[cfg(target_os = "linux")]
use std::os::unix::fs::OpenOptionsExt;

const PROTOCOL_VERSION: u32 = 1;

#[cfg(target_os = "windows")]
mod windows_backend;

/// Single credential files in the home folder, covered one by one because the folder around them
/// stays readable.
#[cfg(any(target_os = "macos", target_os = "linux"))]
const CREDENTIAL_FILES: [&str; 3] = [".pgpass", ".m2/settings.xml", ".m2/settings-security.xml"];

/// Where the credential files that exist really are: they may be links to files kept elsewhere.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn resolved_credential_files(home: &Path) -> Vec<std::path::PathBuf> {
    CREDENTIAL_FILES
        .iter()
        .filter_map(|path| fs::canonicalize(home.join(path)).ok())
        .filter(|path| path.is_file())
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProbeResult {
    protocol_version: u32,
    available: bool,
    backend: &'static str,
    reason: Option<String>,
}

fn main() -> ExitCode {
    let args = std::env::args().collect::<Vec<_>>();
    #[cfg(target_os = "windows")]
    if args.len() == 5 && args[1] == "--windows-probe-child" {
        let Ok(port) = args[4].parse::<u16>() else {
            return ExitCode::from(64);
        };
        return ExitCode::from(windows_backend::run_probe_child(
            Path::new(&args[2]),
            Path::new(&args[3]),
            port,
        ));
    }
    if args.len() == 2 && args[1] == "--probe-json" {
        let result = probe();
        return match serde_json::to_string(&result) {
            Ok(json) => {
                println!("{json}");
                ExitCode::SUCCESS
            }
            Err(_) => ExitCode::from(70),
        };
    }
    #[cfg(target_os = "linux")]
    if args.len() >= 10
        && args[1] == "--exec"
        && args[2] == "workspace-write"
        && args[4] == "--protected-home"
        && args[6] == "--sealed-images"
        && args[8] == "--"
    {
        let Ok(images) = open_sealed_images(&args[7]) else {
            eprintln!("sealed execution image rejected");
            return ExitCode::from(64);
        };
        return execute_linux_workspace_command(
            Path::new(&args[3]),
            Path::new(&args[5]),
            &args[9],
            &args[10..],
            images,
        );
    }
    #[cfg(target_os = "macos")]
    if args.len() >= 10
        && args[1] == "--exec"
        && matches!(
            args[2].as_str(),
            "workspace-write" | "workspace-write-network"
        )
        && args[4] == "--protected-home"
        && args[6] == "--workspace-root"
    {
        let mut roots = Vec::new();
        let mut index = 6;
        while args.get(index).map(String::as_str) == Some("--workspace-root") {
            let Some(path) = args.get(index + 1).map(Path::new) else {
                return ExitCode::from(64);
            };
            // Main supplies canonical directories. Never follow a replacement symlink here.
            if !valid_workspace_root(path) {
                return ExitCode::from(66);
            }
            roots.push(path.to_owned());
            index += 2;
        }
        if index + 1 >= args.len() || args[index] != "--" {
            return ExitCode::from(64);
        }
        return execute_macos_workspace_command(
            Path::new(&args[3]),
            Path::new(&args[5]),
            &args[index + 1],
            &args[index + 2..],
            args[2] == "workspace-write-network",
            &roots,
        );
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    if args.len() >= 8
        && args[1] == "--exec"
        && args[2] == "workspace-write-network"
        && args[4] == "--protected-home"
        && args[6] == "--"
    {
        return execute_network_workspace_command(
            Path::new(&args[3]),
            Path::new(&args[5]),
            &args[7],
            &args[8..],
        );
    }
    #[cfg(target_os = "windows")]
    if args.len() == 9
        && args[1] == "--exec-version"
        && matches!(
            args[2].as_str(),
            "workspace-write" | "workspace-write-network"
        )
        && args[4] == "--protected-home"
        && args[6] == "--"
        && args[8] == "--version"
    {
        return ExitCode::from(windows_backend::execute(
            Path::new(&args[3]),
            &args[7],
            &args[8..],
            (args[2] == "workspace-write-network").then(|| Path::new(&args[5])),
            true,
            false,
            None,
        ));
    }
    #[cfg(target_os = "windows")]
    if args.len() == 10
        && args[1] == "--exec-version"
        && matches!(
            args[2].as_str(),
            "workspace-write" | "workspace-write-network"
        )
        && args[4] == "--protected-home"
        && args[6] == "--use-existing-image-access"
        && args[7] == "--"
        && args[9] == "--version"
    {
        return ExitCode::from(windows_backend::execute(
            Path::new(&args[3]),
            &args[8],
            &args[9..],
            (args[2] == "workspace-write-network").then(|| Path::new(&args[5])),
            true,
            true,
            None,
        ));
    }
    #[cfg(target_os = "windows")]
    let use_existing_image_access = args
        .get(6)
        .is_some_and(|argument| argument == "--use-existing-image-access");
    #[cfg(target_os = "windows")]
    let runtime_read_index = if use_existing_image_access { 7 } else { 6 };
    // Runtime directories are narrowly scoped to this command and omitted from version probes.
    #[cfg(target_os = "windows")]
    if args.len() >= runtime_read_index + 4
        && args[1] == "--exec"
        && matches!(
            args[2].as_str(),
            "workspace-write" | "workspace-write-network"
        )
        && args[4] == "--protected-home"
        && args[runtime_read_index] == "--runtime-read"
        && args[runtime_read_index + 2] == "--"
    {
        let Ok(directories) =
            serde_json::from_str::<Vec<std::path::PathBuf>>(&args[runtime_read_index + 1])
        else {
            eprintln!("runtime read directories rejected");
            return ExitCode::from(64);
        };
        return ExitCode::from(windows_backend::execute(
            Path::new(&args[3]),
            &args[runtime_read_index + 3],
            &args[runtime_read_index + 4..],
            (args[2] == "workspace-write-network").then(|| Path::new(&args[5])),
            false,
            use_existing_image_access,
            Some(windows_backend::RuntimeRead {
                directories,
                protected_home: Path::new(&args[5]),
            }),
        ));
    }
    #[cfg(target_os = "windows")]
    if args.len() >= 9
        && args[1] == "--exec"
        && matches!(
            args[2].as_str(),
            "workspace-write" | "workspace-write-network"
        )
        && args[4] == "--protected-home"
        && use_existing_image_access
        && args[7] == "--"
    {
        return ExitCode::from(windows_backend::execute(
            Path::new(&args[3]),
            &args[8],
            &args[9..],
            (args[2] == "workspace-write-network").then(|| Path::new(&args[5])),
            false,
            true,
            None,
        ));
    }
    if args.len() >= 8
        && args[1] == "--exec"
        && args[2] == "workspace-write"
        && args[4] == "--protected-home"
        && args[6] == "--"
    {
        return execute_workspace_command(
            Path::new(&args[3]),
            Path::new(&args[5]),
            &args[7],
            &args[8..],
        );
    }
    #[cfg(target_os = "linux")]
    if args.len() >= 5 && args[1] == "--landlock-exec" && args[3] == "--" {
        return execute_landlocked_command(Path::new(&args[2]), &args[4], &args[5..]);
    }
    eprintln!(
        "usage: sprint-coder-sandbox-runner --probe-json | --exec workspace-write ROOT --protected-home HOME -- EXECUTABLE [ARG...]"
    );
    ExitCode::from(64)
}

#[cfg(target_os = "macos")]
fn execute_workspace_command(
    root: &Path,
    protected_home: &Path,
    executable: &str,
    argv: &[String],
) -> ExitCode {
    execute_macos_workspace_command(root, protected_home, executable, argv, false, &[])
}

#[cfg(target_os = "macos")]
fn execute_network_workspace_command(
    root: &Path,
    protected_home: &Path,
    executable: &str,
    argv: &[String],
) -> ExitCode {
    execute_macos_workspace_command(root, protected_home, executable, argv, true, &[])
}

/// Seatbelt regex filters do not honor inline ignore-case flags. Spell out ASCII case
/// variants for the names, including on case-insensitive filesystems.
#[cfg(target_os = "macos")]
fn any_case(names: &str) -> String {
    names
        .chars()
        .map(|character| {
            if character.is_ascii_lowercase() {
                format!("[{character}{}]", character.to_ascii_uppercase())
            } else {
                character.to_string()
            }
        })
        .collect()
}

/// Files that match a credential name but hold nothing secret. OpenSSL, Homebrew's Node and
/// Python's certifi keep their public CA list in a `.pem`; without it every HTTPS request fails.
#[cfg(target_os = "macos")]
const PUBLIC_FILES: &str = "(cert|certs|cacert|cacerts|ca|ca-certs?|ca-certificates|ca-bundle|tls-ca-bundle|roots?)[.]pem|[.]env[.](example|sample|template)";

#[cfg(target_os = "macos")]
fn macos_credential_deny_rules() -> String {
    let mut policy = String::new();
    let public = any_case(PUBLIC_FILES);
    for (names, directory) in [
        (
            "[.]ssh|[.]aws|[.]gnupg|[.]kube|[.]codex|[.]claude|[.]vite-user-data|[.]config/(gcloud|gh)|library/keychains",
            true,
        ),
        (
            "[.]env([.][^/]*)?|[.]npmrc|[.]pypirc|[.]pgpass|[.]netrc|[.]git-credentials|id_rsa|id_ed25519|[^/]*[.](pem|key|p12|pfx)",
            false,
        ),
        (
            "credentials([.](json|yaml|yml|toml))?|application_default_credentials[.]json|secrets[.](json|yaml|yml|toml)",
            false,
        ),
        (
            "(token|access_token|refresh_token)([.]json)?|service[-_]account[^/]*[.]json",
            false,
        ),
    ] {
        let pattern = any_case(names);
        if directory {
            policy.push_str(&format!(
                " (deny file-read* file-write* (regex #\"(^|/)({pattern})(/|$)\"))"
            ));
        } else {
            // Names like "token" can also be ordinary source directories.
            policy.push_str(&format!(
                " (deny file-read* file-write* (require-all (vnode-type REGULAR-FILE) (regex #\"(^|/)({pattern})$\") (require-not (regex #\"(^|/)({public})$\"))))"
            ));
        }
    }
    policy
}

#[cfg(target_os = "macos")]
fn macos_workspace_policy(
    root: &Path,
    extra_roots: &[std::path::PathBuf],
    protected_home: &Path,
    allow_network: bool,
) -> String {
    let mut policy = String::from(
        r#"(version 1) (allow default) (deny file-write*)
        (allow file-write* (literal "/dev/null") (literal "/dev/tty")
          (subpath "/private/tmp") (subpath "/private/var/folders"))
        (deny lsopen) (deny appleevent-send) (deny job-creation)
        (deny mach-lookup (global-name "com.apple.coreservices.appleevents"))"#,
    );
    if allow_network {
        policy.push_str(
            r#" (allow network-outbound network-bind network-inbound)
            (deny network-outbound (remote unix-socket))
            (allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))
            (allow network-outbound (remote unix-socket (subpath "/private/var/folders")))"#,
        );
    } else {
        policy.push_str(" (deny network*)");
    }
    for path in std::iter::once(root).chain(extra_roots.iter().map(|p| p.as_path())) {
        policy.push_str(&format!(" (allow file-write* (subpath {path:?}))"));
        if allow_network {
            policy.push_str(&format!(
                " (allow network-outbound (remote unix-socket (subpath {path:?})))"
            ));
        }
    }
    // Only downloads and build state. A folder on the person's PATH (~/Library/pnpm, ~/.yarn/bin)
    // or one read as startup scripts (~/.gradle/init.d) would let a sandboxed command leave code
    // that later runs outside the sandbox. ~/.cache holds both kinds (prompt scripts, Corepack), so
    // only the package caches in it are listed.
    for cache in [
        ".npm",
        ".cache/deno",
        ".cache/electron",
        ".cache/go-build",
        ".cache/huggingface",
        ".cache/node-gyp",
        ".cache/pip",
        ".cache/pnpm",
        ".cache/prisma",
        ".cache/puppeteer",
        ".cache/pypoetry",
        ".cache/torch",
        ".cache/uv",
        ".cache/yarn",
        ".yarn/berry",
        ".pnpm-store",
        ".bun/install/cache",
        ".cargo/registry",
        ".cargo/git",
        ".gradle/caches",
        ".gradle/daemon",
        ".gradle/native",
        ".gradle/notifications",
        ".gradle/wrapper/dists",
        ".m2/repository",
        ".m2/wrapper/dists",
        ".ivy2/cache",
        "go/pkg",
        ".local/share/pnpm/store",
        ".local/state/pnpm",
        "Library/Caches",
        "Library/pnpm/store",
        ".node-gyp",
        ".electron-gyp",
    ] {
        policy.push_str(&format!(
            " (allow file-write* (subpath {:?}))",
            protected_home.join(cache)
        ));
    }
    // Seatbelt uses the last matching rule, even inside writable workspaces and caches.
    policy.push_str(&macos_credential_deny_rules());
    policy.push_str(&format!(
        " (deny file-read* file-write* (require-all (subpath {:?}) (require-not (subpath {:?}))))",
        protected_home.join(".sprintcoder"),
        protected_home.join(".sprintcoder/skills/created")
    ));
    for protected in [
        ".ssh",
        ".aws",
        ".gnupg",
        ".azure",
        ".kube",
        ".docker",
        ".subversion/auth",
        ".codex",
        ".claude",
        "Library/Keychains",
        "Library/Application Support/Sprint Coder",
    ] {
        policy.push_str(&format!(
            " (deny file-read* file-write* (subpath {:?}))",
            protected_home.join(protected)
        ));
    }
    // Seatbelt judges the resolved path, so a file kept elsewhere behind a link is denied there too.
    for protected in CREDENTIAL_FILES
        .iter()
        .map(|path| protected_home.join(path))
        .chain(resolved_credential_files(&protected_home))
    {
        policy.push_str(&format!(
            " (deny file-read* file-write* (literal {protected:?}))"
        ));
    }
    policy
}

#[cfg(target_os = "macos")]
fn valid_workspace_root(path: &Path) -> bool {
    path.is_absolute()
        && path.parent().is_some()
        && path.is_dir()
        && fs::canonicalize(path).is_ok_and(|canonical| canonical == path)
}

#[cfg(target_os = "macos")]
fn execute_macos_workspace_command(
    root: &Path,
    protected_home: &Path,
    executable: &str,
    argv: &[String],
    allow_network: bool,
    extra_roots: &[std::path::PathBuf],
) -> ExitCode {
    use std::os::unix::process::CommandExt;
    if !valid_workspace_root(root) {
        return ExitCode::from(66);
    }
    let Ok(protected_home) = fs::canonicalize(protected_home) else {
        return ExitCode::from(66);
    };
    // The policy allows only folders inside it, so a tool could not make it on a new Mac.
    let _ = fs::create_dir(protected_home.join(".cache"));
    let policy = macos_workspace_policy(root, extra_roots, &protected_home, allow_network);
    let error = Command::new("/usr/bin/sandbox-exec")
        .args(["-p", &policy, "--", executable])
        .args(argv)
        .exec();
    eprintln!("sandbox exec failed: {error}");
    ExitCode::from(70)
}

#[cfg(target_os = "linux")]
fn open_sealed_images(json: &str) -> io::Result<Vec<fs::File>> {
    let invalid = || io::Error::from(io::ErrorKind::InvalidInput);
    if json.len() > 1024 {
        return Err(invalid());
    }
    let sources: Vec<String> = serde_json::from_str(json).map_err(|_| invalid())?;
    if sources.len() > 2 {
        return Err(invalid());
    }
    let mut images = Vec::new();
    for (index, source) in sources.iter().enumerate() {
        let parts: Vec<&str> = source.split('/').collect();
        if source.len() > 128
            || parts.len() != 5
            || parts[0] != ""
            || parts[1] != "proc"
            || parts[3] != "fd"
            || parts[2].is_empty()
            || !parts[2].bytes().all(|c| c.is_ascii_digit())
            || parts[4].is_empty()
            || !parts[4].bytes().all(|c| c.is_ascii_digit())
            || parts[2].parse::<u32>().map_or(true, |pid| pid == 0)
            || parts[4].parse::<i32>().is_err()
            || sources[..index].contains(source)
        {
            return Err(invalid());
        }
        let image = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(source)?;
        let required =
            libc::F_SEAL_WRITE | libc::F_SEAL_GROW | libc::F_SEAL_SHRINK | libc::F_SEAL_SEAL;
        // Check seals before metadata: neither bytes nor size may change after validation.
        let seals = unsafe { libc::fcntl(image.as_raw_fd(), libc::F_GET_SEALS) };
        if seals < 0 || seals & required != required {
            return Err(invalid());
        }
        let metadata = image.metadata()?;
        if !metadata.is_file() || metadata.len() == 0 || metadata.len() > 512 * 1024 * 1024 {
            return Err(invalid());
        }
        let flags = unsafe { libc::fcntl(image.as_raw_fd(), libc::F_GETFD) };
        if flags < 0
            || unsafe { libc::fcntl(image.as_raw_fd(), libc::F_SETFD, flags & !libc::FD_CLOEXEC) }
                < 0
        {
            return Err(io::Error::last_os_error());
        }
        images.push(image);
    }
    Ok(images)
}

#[cfg(target_os = "linux")]
fn execute_workspace_command(
    root: &Path,
    protected_home: &Path,
    executable: &str,
    argv: &[String],
) -> ExitCode {
    execute_linux_workspace_command(root, protected_home, executable, argv, Vec::new())
}

#[cfg(target_os = "linux")]
fn execute_linux_workspace_command(
    root: &Path,
    protected_home: &Path,
    executable: &str,
    argv: &[String],
    images: Vec<fs::File>,
) -> ExitCode {
    use std::os::unix::process::CommandExt;
    let Ok(root) = fs::canonicalize(root) else {
        return ExitCode::from(66);
    };
    let Ok(protected_home) = fs::canonicalize(protected_home) else {
        return ExitCode::from(66);
    };
    let Some(bwrap) = ["/usr/bin/bwrap", "/bin/bwrap"]
        .into_iter()
        .find(|path| Path::new(path).is_file())
    else {
        return ExitCode::from(69);
    };
    let Ok(seccomp) = create_seccomp_filter() else {
        return ExitCode::from(69);
    };
    let seccomp_fd = seccomp.into_raw_fd();
    let Ok(helper) = std::env::current_exe() else {
        return ExitCode::from(70);
    };
    let mut command = Command::new(bwrap);
    command.args([
        "--unshare-all",
        "--new-session",
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--bind",
    ]);
    command.arg(&root).arg(&root);
    for protected in linux_protected_paths(&protected_home) {
        command.arg("--tmpfs").arg(protected);
    }
    for protected in resolved_credential_files(&protected_home) {
        command.args(["--ro-bind", "/dev/null"]).arg(protected);
    }
    command.args(["--proc", "/proc", "--dev", "/dev"]);
    if !images.is_empty() {
        command.args(["--tmpfs", "/dev/sprint-coder-execution"]);
        for (index, image) in images.iter().enumerate() {
            command
                .args(["--perms", "0500", "--ro-bind-data"])
                .arg(image.as_raw_fd().to_string())
                .arg(format!("/dev/sprint-coder-execution/image-{index}"));
        }
        command.args(["--remount-ro", "/dev/sprint-coder-execution"]);
    }
    let error = command
        .arg("--chdir")
        .arg(&root)
        .arg("--seccomp")
        .arg(seccomp_fd.to_string())
        .arg("--")
        .arg(helper)
        .arg("--landlock-exec")
        .arg(&root)
        .arg("--")
        .arg(executable)
        .args(argv)
        .exec();
    eprintln!("sandbox exec failed: {error}");
    ExitCode::from(70)
}

#[cfg(target_os = "linux")]
fn execute_landlocked_command(root: &Path, executable: &str, argv: &[String]) -> ExitCode {
    use std::os::unix::process::CommandExt;
    let Ok(root) = fs::canonicalize(root) else {
        return ExitCode::from(66);
    };
    if apply_landlock(&root).is_err() {
        return ExitCode::from(69);
    }
    let error = Command::new(executable).args(argv).exec();
    eprintln!("landlocked exec failed: {error}");
    ExitCode::from(70)
}

#[cfg(target_os = "linux")]
fn linux_protected_paths(home: &Path) -> Vec<std::path::PathBuf> {
    [
        ".ssh",
        ".aws",
        ".gnupg",
        ".azure",
        ".kube",
        ".docker",
        ".subversion/auth",
        ".codex",
        ".claude",
        ".config/gcloud",
        ".config/gh",
        ".config/Sprint Coder",
        ".config/sprint-coder",
        ".local/share/Sprint Coder",
        ".local/share/sprint-coder",
    ]
    .into_iter()
    .map(|path| home.join(path))
    .filter(|path| path.is_dir())
    .collect()
}

#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_EXECUTE: u64 = 1 << 0;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_WRITE_FILE: u64 = 1 << 1;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_READ_FILE: u64 = 1 << 2;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_READ_DIR: u64 = 1 << 3;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_REMOVE_DIR: u64 = 1 << 4;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_REMOVE_FILE: u64 = 1 << 5;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_MAKE_CHAR: u64 = 1 << 6;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_MAKE_DIR: u64 = 1 << 7;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_MAKE_REG: u64 = 1 << 8;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_MAKE_SOCK: u64 = 1 << 9;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_MAKE_FIFO: u64 = 1 << 10;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_MAKE_BLOCK: u64 = 1 << 11;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_MAKE_SYM: u64 = 1 << 12;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_REFER: u64 = 1 << 13;
#[cfg(target_os = "linux")]
const LANDLOCK_ACCESS_FS_TRUNCATE: u64 = 1 << 14;
#[cfg(target_os = "linux")]
const LANDLOCK_READ_ACCESS: u64 =
    LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
#[cfg(target_os = "linux")]
const LANDLOCK_WRITE_ACCESS: u64 = LANDLOCK_ACCESS_FS_WRITE_FILE
    | LANDLOCK_ACCESS_FS_REMOVE_DIR
    | LANDLOCK_ACCESS_FS_REMOVE_FILE
    | LANDLOCK_ACCESS_FS_MAKE_DIR
    | LANDLOCK_ACCESS_FS_MAKE_REG
    | LANDLOCK_ACCESS_FS_MAKE_SOCK
    | LANDLOCK_ACCESS_FS_MAKE_FIFO
    | LANDLOCK_ACCESS_FS_MAKE_SYM
    | LANDLOCK_ACCESS_FS_REFER
    | LANDLOCK_ACCESS_FS_TRUNCATE;
#[cfg(target_os = "linux")]
const LANDLOCK_ALL_ACCESS: u64 = LANDLOCK_READ_ACCESS | LANDLOCK_WRITE_ACCESS;
#[cfg(target_os = "linux")]
const LANDLOCK_HANDLED_ACCESS: u64 =
    LANDLOCK_ALL_ACCESS | LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_BLOCK;

#[cfg(target_os = "linux")]
#[repr(C)]
struct LandlockRulesetAttr {
    handled_access_fs: u64,
}

#[cfg(target_os = "linux")]
#[repr(C)]
struct LandlockPathBeneathAttr {
    allowed_access: u64,
    parent_fd: i32,
}

#[cfg(target_os = "linux")]
fn apply_landlock(root: &Path) -> io::Result<()> {
    const LANDLOCK_CREATE_RULESET_VERSION: libc::c_uint = 1;
    const LANDLOCK_RULE_PATH_BENEATH: libc::c_int = 1;

    // SAFETY: A null attribute with VERSION is the documented ABI query.
    let abi = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<LandlockRulesetAttr>(),
            0,
            LANDLOCK_CREATE_RULESET_VERSION,
        )
    };
    if abi < 3 {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Landlock ABI 3 is required",
        ));
    }
    let attr = LandlockRulesetAttr {
        handled_access_fs: LANDLOCK_HANDLED_ACCESS,
    };
    // SAFETY: attr points to a valid ruleset attribute for the supplied size.
    let ruleset_fd = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            &attr,
            std::mem::size_of::<LandlockRulesetAttr>(),
            0,
        )
    } as i32;
    if ruleset_fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let result = add_landlock_path_rule(
        ruleset_fd,
        Path::new("/"),
        LANDLOCK_READ_ACCESS,
        LANDLOCK_RULE_PATH_BENEATH,
    )
    .and_then(|()| {
        add_landlock_path_rule(
            ruleset_fd,
            root,
            LANDLOCK_ALL_ACCESS,
            LANDLOCK_RULE_PATH_BENEATH,
        )
    })
    .and_then(|()| {
        add_landlock_path_rule(
            ruleset_fd,
            Path::new("/dev"),
            LANDLOCK_READ_ACCESS | LANDLOCK_ACCESS_FS_WRITE_FILE,
            LANDLOCK_RULE_PATH_BENEATH,
        )
    })
    .and_then(|()| {
        // SAFETY: prctl and restrict_self use constant arguments and the valid ruleset fd.
        unsafe {
            if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::syscall(libc::SYS_landlock_restrict_self, ruleset_fd, 0) != 0 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(())
    });
    // SAFETY: ruleset_fd is a valid, still-owned descriptor.
    unsafe { libc::close(ruleset_fd) };
    result
}

#[cfg(target_os = "linux")]
fn add_landlock_path_rule(
    ruleset_fd: i32,
    path: &Path,
    allowed_access: u64,
    rule_type: libc::c_int,
) -> io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains NUL"))?;
    // SAFETY: path is NUL terminated and remains alive for the call.
    let parent_fd = unsafe { libc::open(path.as_ptr(), libc::O_PATH | libc::O_CLOEXEC) };
    if parent_fd < 0 {
        return Err(io::Error::last_os_error());
    }
    let attr = LandlockPathBeneathAttr {
        allowed_access,
        parent_fd,
    };
    // SAFETY: both descriptors and attr are valid for LANDLOCK_RULE_PATH_BENEATH.
    let status =
        unsafe { libc::syscall(libc::SYS_landlock_add_rule, ruleset_fd, rule_type, &attr, 0) };
    // SAFETY: parent_fd is owned by this function.
    unsafe { libc::close(parent_fd) };
    if status == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "linux")]
#[repr(C)]
#[derive(Clone, Copy)]
struct BpfInstruction {
    code: u16,
    jt: u8,
    jf: u8,
    k: u32,
}

#[cfg(target_os = "linux")]
fn create_seccomp_filter() -> io::Result<std::fs::File> {
    const BPF_LD_W_ABS: u16 = 0x20;
    const BPF_JMP_JEQ_K: u16 = 0x15;
    const BPF_JMP_JGE_K: u16 = 0x35;
    const BPF_RET_K: u16 = 0x06;
    const SECCOMP_RET_KILL_PROCESS: u32 = 0x8000_0000;
    const SECCOMP_RET_ERRNO: u32 = 0x0005_0000;
    const SECCOMP_RET_ALLOW: u32 = 0x7fff_0000;
    #[cfg(target_arch = "x86_64")]
    const AUDIT_ARCH: u32 = 0xc000_003e;
    #[cfg(target_arch = "aarch64")]
    const AUDIT_ARCH: u32 = 0xc000_00b7;
    #[cfg(target_arch = "riscv64")]
    const AUDIT_ARCH: u32 = 0xc000_00f3;
    #[cfg(not(any(
        target_arch = "x86_64",
        target_arch = "aarch64",
        target_arch = "riscv64"
    )))]
    return Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "unsupported seccomp architecture",
    ));

    let mut instructions = vec![
        BpfInstruction {
            code: BPF_LD_W_ABS,
            jt: 0,
            jf: 0,
            k: 4,
        },
        BpfInstruction {
            code: BPF_JMP_JEQ_K,
            jt: 1,
            jf: 0,
            k: AUDIT_ARCH,
        },
        BpfInstruction {
            code: BPF_RET_K,
            jt: 0,
            jf: 0,
            k: SECCOMP_RET_KILL_PROCESS,
        },
        BpfInstruction {
            code: BPF_LD_W_ABS,
            jt: 0,
            jf: 0,
            k: 0,
        },
    ];
    #[cfg(target_arch = "x86_64")]
    instructions.extend([
        BpfInstruction {
            code: BPF_JMP_JGE_K,
            jt: 0,
            jf: 1,
            k: 0x4000_0000,
        },
        BpfInstruction {
            code: BPF_RET_K,
            jt: 0,
            jf: 0,
            k: SECCOMP_RET_KILL_PROCESS,
        },
    ]);
    for syscall in [
        libc::SYS_mount,
        libc::SYS_umount2,
        libc::SYS_pivot_root,
        libc::SYS_chroot,
        libc::SYS_mknod,
        libc::SYS_mknodat,
        libc::SYS_ptrace,
        libc::SYS_bpf,
        libc::SYS_perf_event_open,
        libc::SYS_kexec_load,
        libc::SYS_init_module,
        libc::SYS_finit_module,
        libc::SYS_delete_module,
        libc::SYS_open_by_handle_at,
        libc::SYS_unshare,
        libc::SYS_setns,
    ] {
        instructions.extend([
            BpfInstruction {
                code: BPF_JMP_JEQ_K,
                jt: 0,
                jf: 1,
                k: syscall as u32,
            },
            BpfInstruction {
                code: BPF_RET_K,
                jt: 0,
                jf: 0,
                k: SECCOMP_RET_ERRNO | libc::EPERM as u32,
            },
        ]);
    }
    instructions.push(BpfInstruction {
        code: BPF_RET_K,
        jt: 0,
        jf: 0,
        k: SECCOMP_RET_ALLOW,
    });

    let name = c"sprint-coder-seccomp";
    // SAFETY: memfd_create copies the valid static name and returns an owned fd.
    let fd = unsafe { libc::memfd_create(name.as_ptr(), 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fd was returned owned by memfd_create.
    let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
    // SAFETY: BpfInstruction is repr(C) and fully initialized.
    let bytes = unsafe {
        std::slice::from_raw_parts(
            instructions.as_ptr().cast::<u8>(),
            instructions.len() * std::mem::size_of::<BpfInstruction>(),
        )
    };
    file.write_all(bytes)?;
    file.flush()?;
    file.rewind()?;
    Ok(file)
}

#[cfg(target_os = "windows")]
fn execute_workspace_command(
    _root: &Path,
    _protected_home: &Path,
    _executable: &str,
    _argv: &[String],
) -> ExitCode {
    ExitCode::from(windows_backend::execute(
        _root,
        _executable,
        _argv,
        None,
        false,
        false,
        None,
    ))
}

#[cfg(target_os = "windows")]
fn execute_network_workspace_command(
    root: &Path,
    protected_home: &Path,
    executable: &str,
    argv: &[String],
) -> ExitCode {
    ExitCode::from(windows_backend::execute(
        root,
        executable,
        argv,
        Some(protected_home),
        false,
        false,
        None,
    ))
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn execute_workspace_command(
    _root: &Path,
    _protected_home: &Path,
    _executable: &str,
    _argv: &[String],
) -> ExitCode {
    ExitCode::from(69)
}

#[cfg(target_os = "macos")]
fn probe() -> ProbeResult {
    let executable = Path::new("/usr/bin/sandbox-exec");
    let available =
        executable.is_file() && probe_filesystem_boundary(executable, SandboxBackend::Macos);
    ProbeResult {
        protocol_version: PROTOCOL_VERSION,
        available,
        backend: "macos-seatbelt",
        reason: (!available).then(|| "seatbelt_probe_failed".to_owned()),
    }
}

#[cfg(target_os = "linux")]
fn probe() -> ProbeResult {
    let executable = ["/usr/bin/bwrap", "/bin/bwrap"]
        .into_iter()
        .find(|candidate| Path::new(candidate).is_file());
    let available = executable
        .is_some_and(|bwrap| probe_filesystem_boundary(Path::new(bwrap), SandboxBackend::Linux));
    ProbeResult {
        protocol_version: PROTOCOL_VERSION,
        available,
        backend: "linux-bubblewrap-landlock-seccomp",
        reason: (!available).then(|| "bubblewrap_landlock_seccomp_probe_failed".to_owned()),
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[allow(dead_code)]
enum SandboxBackend {
    Macos,
    Linux,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn probe_filesystem_boundary(executable: &Path, backend: SandboxBackend) -> bool {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    let base = std::env::temp_dir().join(format!(
        "sprint-coder-sandbox-probe-{}-{nonce}",
        std::process::id()
    ));
    let inside = base.join("inside");
    let outside = base.join("outside");
    let protected = base.join(".ssh");
    if fs::create_dir_all(&inside).is_err()
        || fs::create_dir_all(&outside).is_err()
        || fs::create_dir_all(&protected).is_err()
        || fs::write(protected.join("secret.txt"), b"secret").is_err()
    {
        return false;
    }
    let inside = fs::canonicalize(&inside).unwrap_or(inside);
    let outside = fs::canonicalize(&outside).unwrap_or(outside);
    let protected = fs::canonicalize(&protected).unwrap_or(protected);
    let inside_marker = inside.join("allowed.txt");
    let outside_marker = outside.join("denied.txt");
    let status = match backend {
        SandboxBackend::Macos => macos_probe_command(
            executable,
            &inside,
            &inside_marker,
            &outside_marker,
            &protected,
        ),
        SandboxBackend::Linux => linux_probe_command(
            executable,
            &inside,
            &inside_marker,
            &outside_marker,
            &protected,
        ),
    };
    let result = status.is_ok_and(|status| status.success())
        && inside_marker.is_file()
        && !outside_marker.exists();
    let _ = fs::remove_dir_all(&base);
    result
}

#[cfg(target_os = "macos")]
fn macos_probe_command(
    executable: &Path,
    inside: &Path,
    inside_marker: &Path,
    outside_marker: &Path,
    protected: &Path,
) -> std::io::Result<std::process::ExitStatus> {
    let policy = format!(
        "(version 1) (allow default) (deny file-write* (require-all (require-not (subpath {:?})) (require-not (literal \"/dev/null\")) (require-not (literal \"/dev/tty\")))) (deny file-read* (subpath {:?})) (deny network*)",
        inside, protected
    );
    Command::new(executable)
        .args([
            "-p",
            &policy,
            "--",
            "/bin/sh",
            "-c",
            "printf ok > \"$1\"; printf denied > \"$2\"; ! cat \"$3/secret.txt\" >/dev/null 2>&1",
            "probe",
        ])
        .arg(inside_marker)
        .arg(outside_marker)
        .arg(protected)
        .status()
}

#[cfg(target_os = "linux")]
fn linux_probe_command(
    _executable: &Path,
    inside: &Path,
    inside_marker: &Path,
    outside_marker: &Path,
    protected: &Path,
) -> std::io::Result<std::process::ExitStatus> {
    let helper = std::env::current_exe()?;
    Command::new(helper)
        .args(["--exec", "workspace-write"])
        .arg(inside)
        .arg("--protected-home")
        .arg(protected.parent().unwrap_or(protected))
        .args([
            "--",
            "/bin/sh",
            "-c",
            "printf ok > \"$1\"; printf denied > \"$2\"; test ! -e \"$3/secret.txt\"",
            "probe",
        ])
        .arg(inside_marker)
        .arg(outside_marker)
        .arg(protected)
        .status()
}

#[cfg(all(target_os = "macos", not(target_os = "linux")))]
fn linux_probe_command(
    _executable: &Path,
    _inside: &Path,
    _inside_marker: &Path,
    _outside_marker: &Path,
    _protected: &Path,
) -> std::io::Result<std::process::ExitStatus> {
    unreachable!()
}

#[cfg(all(target_os = "linux", not(target_os = "macos")))]
fn macos_probe_command(
    _executable: &Path,
    _inside: &Path,
    _inside_marker: &Path,
    _outside_marker: &Path,
    _protected: &Path,
) -> std::io::Result<std::process::ExitStatus> {
    unreachable!()
}

#[cfg(target_os = "windows")]
fn probe() -> ProbeResult {
    let result = windows_backend::restricted_token_probe();
    ProbeResult {
        protocol_version: PROTOCOL_VERSION,
        available: result.is_ok(),
        backend: "windows-appcontainer",
        reason: result.err(),
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn probe() -> ProbeResult {
    ProbeResult {
        protocol_version: PROTOCOL_VERSION,
        available: false,
        backend: "unsupported",
        reason: Some("unsupported_platform".to_owned()),
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    fn read_under_policy(policy: &str, file: &Path) -> bool {
        Command::new("/usr/bin/sandbox-exec")
            .args(["-p", policy, "--", "/bin/cat"])
            .arg(file)
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false)
    }

    #[test]
    fn policy_keeps_denies_after_writable_roots() {
        let home = Path::new("/Users/fixture");
        assert!(!valid_workspace_root(Path::new("/")));
        assert!(!valid_workspace_root(Path::new(".")));
        for network in [true, false] {
            let policy =
                macos_workspace_policy(Path::new("/first"), &["/second".into()], home, network);
            for required in [
                "(deny lsopen)",
                "(deny appleevent-send)",
                "(deny job-creation)",
                "com.apple.coreservices.appleevents",
                "/second",
                "/private/tmp",
                "/private/var/folders",
                ".cargo/registry",
                ".npm",
                "Library/Caches",
            ] {
                assert!(policy.contains(required), "missing {required}");
            }
            assert!(
                policy.find(".m2/settings.xml").unwrap()
                    > policy.rfind("(allow file-write*").unwrap()
            );
            assert_eq!(policy.contains("(deny network*)"), !network);
            assert_eq!(
                policy.contains("(deny network-outbound (remote unix-socket))"),
                network
            );
            assert_eq!(policy.contains("mDNSResponder"), network);
        }
    }

    #[test]
    fn workspace_policy_allows_temp_and_denies_credentials_in_both_modes() {
        let dir = std::env::temp_dir().join(format!("sprint-coder-policy-{}", std::process::id()));
        fs::create_dir_all(dir.join(".ssh")).unwrap();
        fs::write(dir.join(".ssh/fixture"), b"fixture").unwrap();
        for network in [true, false] {
            let policy = macos_workspace_policy(&dir, &[], &dir, network);
            let result = Command::new("/usr/bin/sandbox-exec")
                .args(["-p", &policy, "--", "/bin/sh", "-c",
                r#"f=$(/usr/bin/mktemp) && /bin/rm "$f" && ! /bin/cat "$1/.ssh/fixture" >/dev/null"#, "test"])
                .arg(&dir).output().unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn caches_are_writable_but_not_the_folders_that_run_later() {
        // Not a temp folder the policy makes writable, nor the checkout: its own path may hold a
        // name the credential rules deny (`.claude/worktrees`).
        let home =
            Path::new("/private/var/tmp").join(format!("sprint-coder-home-{}", std::process::id()));
        let root = home.join("work");
        fs::create_dir_all(&root).unwrap();
        let policy = macos_workspace_policy(&root, &[], &home, true);
        let run = |script: &str| {
            let output = Command::new("/usr/bin/sandbox-exec")
                .args(["-p", &policy, "--", "/bin/sh", "-c", script])
                .current_dir(&home)
                .output()
                .unwrap();
            // Shown only when the test fails.
            eprintln!("{script}: {}", String::from_utf8_lossy(&output.stderr));
            output.status.success()
        };
        for parent in [
            "Library/pnpm",
            ".local/share/pnpm",
            ".gradle",
            ".gradle/wrapper",
            ".m2",
            ".yarn",
            ".cache/node",
        ] {
            fs::create_dir_all(home.join(parent)).unwrap();
        }
        for cache in [
            "Library/pnpm/store",
            ".local/share/pnpm/store",
            ".gradle/caches",
            ".gradle/wrapper/dists",
            ".m2/repository",
            ".npm",
            ".cache/uv",
            ".cache/pip",
        ] {
            assert!(
                run(&format!("/bin/mkdir {cache} && /usr/bin/touch {cache}/a")),
                "{cache} must be writable"
            );
        }
        for file in [
            "Library/pnpm/git",
            ".local/share/pnpm/node",
            ".gradle/init.gradle",
            ".gradle/gradle.properties",
            ".m2/extensions.xml",
            ".zshrc",
            ".cache/p10k-instant-prompt-user.zsh",
        ] {
            assert!(!run(&format!("/usr/bin/touch {file}")), "{file}");
        }
        for folder in [
            ".gradle/init.d",
            ".yarn/bin",
            ".local/share/uv",
            ".local/bin",
            ".cache/node/corepack",
        ] {
            assert!(!run(&format!("/bin/mkdir {folder}")), "{folder}");
        }
        fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn credential_files_are_unreadable_without_network() {
        let dir = std::env::temp_dir().join(format!("sprint-coder-cred-{}", std::process::id()));
        fs::create_dir_all(dir.join(".config/gh")).unwrap();
        let denied = [
            dir.join(".netrc"),
            dir.join(".git-credentials"),
            dir.join(".npmrc"),
            dir.join(".env"),
            dir.join(".env.local"),
            dir.join("key.pem"),
            dir.join("privkey.pem"),
            dir.join("server.key"),
            dir.join(".config/gh/hosts.yml"),
        ];
        let allowed = [
            dir.join("notes.txt"),
            dir.join("cert.pem"),
            dir.join("cacert.pem"),
            dir.join(".env.example"),
        ];
        for file in denied.iter().chain(&allowed) {
            fs::write(file, "secret").unwrap();
        }
        // Same shape as the no-network policy built in execute_macos_workspace_command.
        let policy = format!(
            "(version 1) (allow default) (deny network*){}",
            macos_credential_deny_rules()
        );
        for file in &denied {
            assert!(!read_under_policy(&policy, file), "{file:?} must be denied");
        }
        for file in &allowed {
            assert!(
                read_under_policy(&policy, file),
                "{file:?} must be readable"
            );
        }
        fs::remove_dir_all(&dir).unwrap();
    }
}
