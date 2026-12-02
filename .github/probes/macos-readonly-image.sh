#!/usr/bin/env bash
set -euo pipefail

[[ $(uname -m) == arm64 && $(sw_vers -productVersion) == 26.* ]]
[[ $(id -u nobody) != 0 ]]
case " $(id -Gn nobody) " in
  *' admin '* | *' wheel '*) echo 'SC1404 result=unsupported reason=fixture-user-is-privileged'; exit 1 ;;
esac
printf 'SC1404 os=%s build=%s architecture=arm64\n' "$(sw_vers -productVersion)" "$(sw_vers -buildVersion)"

runner="$PWD/apps/desktop/sandbox-runner/target/release/sprint-coder-sandbox-runner"
source_file="$PWD/.github/probes/macos-readonly-image.c"
root_dir=$(sudo -n /usr/bin/mktemp -d /private/var/run/sprint-coder-1404.XXXXXXXX)
[[ $root_dir =~ ^/private/var/run/sprint-coder-1404\.[[:alnum:]]{8}$ && ! -L $root_dir ]]
build_dir=''
attach_attempted=0
cleanup() {
  local status=$?
  trap - EXIT
  set +e
  if [[ -n $build_dir ]]; then /bin/rm -f "$build_dir/fixture"; /bin/rmdir "$build_dir" || status=1; fi
  if [[ $attach_attempted == 1 ]] && ! sudo -n /usr/bin/hdiutil detach "$root_dir/volume" >/dev/null; then
    # Only the disposable runner can now reclaim this area. Do not force a detach or delete its backing file.
    echo 'SC1404 result=unsupported reason=fixture-volume-not-detached' >&2
    exit 1
  fi
  sudo -n /bin/rm -f "$root_dir/fixture.dmg" "$root_dir/stage/fixture" "$root_dir/fixture" \
    "$root_dir/sandbox-runner" "$root_dir/workspace/marker" "$root_dir/outside/marker" || status=1
  for child in volume stage workspace outside home; do
    if [[ -d $root_dir/$child ]]; then sudo -n /bin/rmdir "$root_dir/$child" || status=1; fi
  done
  sudo -n /bin/rmdir "$root_dir" || status=1
  exit "$status"
}
trap cleanup EXIT
build_dir=$(/usr/bin/mktemp -d)
/usr/bin/xcrun clang -arch arm64 -std=c17 -D_DARWIN_C_SOURCE -Wall -Wextra -Werror \
  "$source_file" -o "$build_dir/fixture"
/usr/bin/codesign --force --timestamp=none --sign - "$build_dir/fixture"
/usr/bin/codesign --verify --strict "$build_dir/fixture"
uuid=$(/usr/bin/xcrun dwarfdump --uuid "$build_dir/fixture" | /usr/bin/awk '{print tolower($2)}' | /usr/bin/tr -d '-')
[[ $uuid =~ ^[a-f0-9]{32}$ ]]
sha256() { /usr/bin/shasum -a 256 "$1" | /usr/bin/awk '{print $1}'; }
expected_sha=$(sha256 "$build_dir/fixture")

sudo -n /bin/chmod 0755 "$root_dir"
sudo -n /usr/bin/install -d -o root -g wheel -m 0755 "$root_dir/stage" "$root_dir/volume"
sudo -n /usr/bin/install -d -o nobody -g "$(id -gn nobody)" -m 0700 \
  "$root_dir/workspace" "$root_dir/outside" "$root_dir/home"
sudo -n /usr/bin/install -o root -g wheel -m 0555 "$build_dir/fixture" "$root_dir/stage/fixture"
sudo -n /usr/bin/install -o root -g wheel -m 0555 "$build_dir/fixture" "$root_dir/fixture"
sudo -n /usr/bin/install -o root -g wheel -m 0555 "$runner" "$root_dir/sandbox-runner"
[[ $(sha256 "$runner") == "$(sha256 "$root_dir/sandbox-runner")" ]]
image="$root_dir/fixture.dmg"
mount_dir="$root_dir/volume"
executable="$mount_dir/fixture"
sudo -n /usr/bin/hdiutil create -srcfolder "$root_dir/stage" -format UDRO -fs HFS+ \
  -quiet "$image"
sudo -n /bin/chmod 0444 "$image"
image_sha=$(sha256 "$image")
attach_attempted=1
sudo -n /usr/bin/hdiutil attach -readonly -owners on -nobrowse -noautoopen \
  -mountpoint "$mount_dir" -quiet "$image"

mounted_device() {
  sudo -n /usr/bin/hdiutil info -plist | /usr/bin/python3 -c '
import plistlib, sys
image, mount = sys.argv[1:]
volumes = [entry["dev-entry"] for item in plistlib.loads(sys.stdin.buffer.read())["images"]
           if item.get("image-path") == image for entry in item["system-entities"]
           if entry.get("mount-point") == mount]
if len(volumes) != 1 or not volumes[0].startswith("/dev/disk"):
    raise SystemExit("SC1404 result=unsupported reason=mount-backing-binding-unconfirmed")
print(volumes[0])
' "$image" "$mount_dir"
}
run_as_fixture_user() {
  sudo -n -u nobody -- /usr/bin/env -i PATH=/usr/bin:/bin HOME="$root_dir/home" "$@"
}

device_before=$(mounted_device)
[[ $(sha256 "$executable") == "$expected_sha" ]]
/usr/bin/codesign --verify --strict "$executable"
/usr/bin/xcrun otool -L "$executable"
mount_before=$(run_as_fixture_user "$root_dir/fixture" "$image" "$mount_dir" "$executable")
[[ $mount_before == *" source=$device_before "* ]]
outside="$root_dir/outside/marker"
run_as_fixture_user /usr/bin/touch "$outside"
sudo -n /bin/rm "$outside"
output=$(run_as_fixture_user "$root_dir/sandbox-runner" --exec workspace-write "$root_dir/workspace" \
  --protected-home "$root_dir/home" -- "$executable" "$image" "$mount_dir" "$executable" \
  "$uuid" "$root_dir/workspace/marker" "$outside")
mount_after=$(run_as_fixture_user "$root_dir/fixture" "$image" "$mount_dir" "$executable")
[[ $mount_before == "$mount_after" && $mount_before == "${output%%$'\n'*}" ]]
[[ $device_before == "$(mounted_device)" && $(sha256 "$image") == "$image_sha" ]]
[[ $(sha256 "$executable") == "$expected_sha" ]]
run_as_fixture_user /usr/bin/test -f "$root_dir/workspace/marker"
run_as_fixture_user /usr/bin/test ! -e "$outside"
/usr/bin/printf '%s\n' "$output"
printf 'SC1404 fixture_sha256=%s image_sha256=%s result=synthetic-mounted-execution-confirmed\n' "$expected_sha" "$image_sha"
