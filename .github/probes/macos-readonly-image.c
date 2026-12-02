#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <libproc.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/acl.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <unistd.h>

static void require(bool condition, const char *reason) {
    if (condition) return;
    fprintf(stderr, "SC1404 result=unsupported reason=%s\n", reason);
    exit(EXIT_FAILURE);
}

static void verify_protected_path(const char *path, bool directory, struct stat *entry) {
    require(lstat(path, entry) == 0, "protected-entry-unavailable");
    const bool protected_entry = (directory ? S_ISDIR(entry->st_mode) : S_ISREG(entry->st_mode)) &&
        entry->st_uid == 0 && (entry->st_mode & 0022) == 0 &&
        (directory || entry->st_nlink == 1);
    if (!protected_entry) {
        fprintf(stderr, "SC1404 protected_entry=%s owner=%ju mode=%04jo links=%ju\n",
                path, (uintmax_t)entry->st_uid, (uintmax_t)(entry->st_mode & 07777),
                (uintmax_t)entry->st_nlink);
        require(false, "protected-entry-permissions");
    }
    acl_t acl = acl_get_link_np(path, ACL_TYPE_EXTENDED);
    if (acl == NULL) {
        require(errno == ENOENT, "acl-unavailable");
        return;
    }
    acl_entry_t item;
    int result = acl_get_entry(acl, ACL_FIRST_ENTRY, &item);
    while (result == 0) {
        acl_tag_t tag;
        require(acl_get_tag_type(item, &tag) == 0 && tag == ACL_EXTENDED_DENY,
                "additional-acl-grant");
        result = acl_get_entry(acl, ACL_NEXT_ENTRY, &item);
    }
    require(result == -1 && errno == EINVAL, "acl-enumeration-failed");
    acl_free(acl);
}

static void verify_ancestry(const char *path, bool directory, struct stat *entry) {
    char parent[PATH_MAX];
    require(realpath(path, parent) != NULL && strcmp(path, parent) == 0, "noncanonical-path");
    verify_protected_path(path, directory, entry);
    struct stat ignored;
    while (strcmp(parent, "/") != 0) {
        char *slash = strrchr(parent, '/');
        slash[slash == parent ? 1 : 0] = '\0';
        verify_protected_path(parent, true, &ignored);
    }
}

static void verify_image(const char *image, const char *mount, const char *executable) {
    struct stat backing, mount_root, file;
    verify_ancestry(image, false, &backing);
    verify_ancestry(mount, true, &mount_root);
    verify_ancestry(executable, false, &file);
    struct statfs mounted, file_fs;
    require(statfs(mount, &mounted) == 0 && statfs(executable, &file_fs) == 0,
            "mount-stat-unavailable");
    require(mounted.f_owner == 0 && (mounted.f_flags & MNT_RDONLY) != 0 &&
            (mounted.f_flags & (MNT_NOEXEC | MNT_IGNORE_OWNERSHIP | MNT_UNION)) == 0 &&
            strcmp(mounted.f_mntonname, mount) == 0, "mount-ownership-or-flags");
    require(mount_root.st_dev != backing.st_dev && file.st_dev == mount_root.st_dev &&
            memcmp(&mounted.f_fsid, &file_fs.f_fsid, sizeof(mounted.f_fsid)) == 0,
            "mount-device-mismatch");
    printf("SC1404 mount_owner=%ju mount_flags=0x%x fsid=%d:%d source=%s backing=%ju:%ju executable=%ju:%ju\n",
           (uintmax_t)mounted.f_owner, mounted.f_flags, mounted.f_fsid.val[0], mounted.f_fsid.val[1],
           mounted.f_mntfromname,
           (uintmax_t)backing.st_dev, (uintmax_t)backing.st_ino,
           (uintmax_t)file.st_dev, (uintmax_t)file.st_ino);
}

static void verify_held_file(int fd, const char *path) {
    struct stat held, named;
    verify_ancestry(path, false, &named);
    require(fstat(fd, &held) == 0 && held.st_dev == named.st_dev && held.st_ino == named.st_ino &&
            held.st_size == named.st_size, "held-file-identity-mismatch");
    struct statfs held_fs, named_fs;
    require(fstatfs(fd, &held_fs) == 0 && statfs(path, &named_fs) == 0 &&
            held_fs.f_owner == named_fs.f_owner && held_fs.f_flags == named_fs.f_flags &&
            memcmp(&held_fs.f_fsid, &named_fs.f_fsid, sizeof(held_fs.f_fsid)) == 0 &&
            strcmp(held_fs.f_mntfromname, named_fs.f_mntfromname) == 0 &&
            strcmp(held_fs.f_mntonname, named_fs.f_mntonname) == 0,
            "held-file-filesystem-mismatch");
}

static void hold_fixture(const char *image, const char *mount, const char *executable) {
    int backing = open(image, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    int file = open(executable, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    require(backing >= 0 && file >= 0, "cannot-hold-fixture-files");
    verify_held_file(backing, image);
    verify_held_file(file, executable);
    verify_image(image, mount, executable);
    require(fflush(stdout) == 0, "cannot-publish-held-witness");
    // Parent holds this pipe open until the sandbox child is reaped. EOF releases a failed probe.
    if (getchar() == '\n') {
        verify_held_file(backing, image);
        verify_held_file(file, executable);
        verify_image(image, mount, executable);
    }
    require(close(file) == 0 && close(backing) == 0, "cannot-close-fixture-files");
}

static void require_busy_fixture(const char *image, const char *mount, const char *executable,
                                 const char *device) {
    static const char prefix[] = "/Library/sprint-coder-1404.";
    static const char suffix[] = "/volume";
    const size_t base_len = sizeof(prefix) - 1 + 8;
    require(geteuid() == 0 && strlen(mount) == base_len + sizeof(suffix) - 1 &&
            strncmp(mount, prefix, sizeof(prefix) - 1) == 0 &&
            strcmp(mount + base_len, suffix) == 0, "unmount-outside-owned-fixture");
    for (size_t i = sizeof(prefix) - 1; i < base_len; i++) {
        require(isalnum((unsigned char)mount[i]), "unmount-outside-owned-fixture");
    }
    char expected[PATH_MAX];
    snprintf(expected, sizeof(expected), "%.*s/fixture.dmg", (int)base_len, mount);
    require(strcmp(image, expected) == 0, "unmount-outside-owned-fixture");
    snprintf(expected, sizeof(expected), "%s/fixture", mount);
    require(strcmp(executable, expected) == 0, "unmount-outside-owned-fixture");
    verify_image(image, mount, executable);
    struct statfs mounted;
    require(statfs(mount, &mounted) == 0 && strcmp(mounted.f_mntfromname, device) == 0 &&
            strcmp(mounted.f_mntonname, mount) == 0, "unmount-fixture-device-mismatch");
    require(unmount(mount, 0) == -1 && errno == EBUSY, "ordinary-unmount-did-not-return-ebusy");
    puts("SC1404 ordinary_unmount_while_held=EBUSY");
}

static void image_uuid(const struct mach_header *header, char text[33]) {
    require(header != NULL && header->magic == MH_MAGIC_64, "invalid-loaded-header");
    const uint8_t *cursor = (const uint8_t *)header + sizeof(struct mach_header_64);
    size_t remaining = header->sizeofcmds;
    for (uint32_t i = 0; i < header->ncmds; i++) {
        require(remaining >= sizeof(struct load_command), "invalid-load-commands");
        const struct load_command *cmd = (const struct load_command *)cursor;
        require(cmd->cmdsize >= sizeof(*cmd) && cmd->cmdsize <= remaining,
                "invalid-load-command-size");
        if (cmd->cmd == LC_UUID) {
            require(cmd->cmdsize == sizeof(struct uuid_command), "invalid-uuid-command");
            const struct uuid_command *uuid = (const struct uuid_command *)cmd;
            for (unsigned j = 0; j < sizeof(uuid->uuid); j++) {
                snprintf(text + j * 2, 3, "%02x", uuid->uuid[j]);
            }
            return;
        }
        cursor += cmd->cmdsize;
        remaining -= cmd->cmdsize;
    }
    require(false, "loaded-image-missing-uuid");
}

static void confirm_workspace_boundary(const char *permitted, const char *blocked) {
    int fd = open(permitted, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    require(fd >= 0 && close(fd) == 0, "workspace-marker-create-failed");
    fd = open(blocked, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    require(fd == -1 && (errno == EPERM || errno == EACCES), "outside-write-not-denied");
    puts("SC1404 workspace_marker=created outside_marker=denied");
}

int main(int argc, char **argv) {
    if (argc == 6 && strcmp(argv[1], "--expect-busy") == 0) {
        require_busy_fixture(argv[2], argv[3], argv[4], argv[5]);
        return EXIT_SUCCESS;
    }
    require(getuid() != 0 && geteuid() == getuid(), "fixture-must-be-unprivileged");
    if (argc == 5 && strcmp(argv[1], "--hold") == 0) {
        hold_fixture(argv[2], argv[3], argv[4]);
        return EXIT_SUCCESS;
    }
    require(argc == 4 || argc == 7, "invalid-fixture-arguments");
    verify_image(argv[1], argv[2], argv[3]);
    if (argc == 4) return EXIT_SUCCESS;

    char executable[PROC_PIDPATHINFO_MAXSIZE];
    require(proc_pidpath(getpid(), executable, sizeof(executable)) > 0 &&
            strcmp(executable, argv[3]) == 0, "live-executable-path-mismatch");
    char uuid[33];
    image_uuid(_dyld_get_image_header(0), uuid);
    require(strcmp(uuid, argv[4]) == 0, "live-executable-uuid-mismatch");
    printf("SC1404 live_executable_uuid=%s uid=%ju\n", uuid, (uintmax_t)getuid());

    bool libsystem = false;
    uint32_t count = _dyld_image_count();
    for (uint32_t i = 1; i < count; i++) {
        const char *name = _dyld_get_image_name(i);
        require(name != NULL && (strncmp(name, "/usr/lib/", 9) == 0 ||
                strncmp(name, "/System/Library/", 16) == 0), "non-system-library-observed");
        image_uuid(_dyld_get_image_header(i), uuid);
        printf("SC1404 loaded_image=%s uuid=%s\n", name, uuid);
        if (strcmp(name, "/usr/lib/libSystem.B.dylib") == 0) libsystem = true;
    }
    require(libsystem, "expected-system-library-not-loaded");
    confirm_workspace_boundary(argv[5], argv[6]);
    return EXIT_SUCCESS;
}
