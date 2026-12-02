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
root_dir=$(sudo -n /usr/bin/mktemp -d /Library/sprint-coder-1404.XXXXXXXX)
[[ $root_dir =~ ^/Library/sprint-coder-1404\.[[:alnum:]]{8}$ && ! -L $root_dir ]]
build_dir=''
attach_attempted=0
cleanup() {
  local status=$?
  trap - EXIT
  set +e
  if [[ -n $build_dir ]]; then
    /bin/rm -f "$build_dir/fixture" "$build_dir/formula.json" "$build_dir/gh" "$build_dir/dyld.log"
    /bin/rmdir "$build_dir" || status=1
  fi
  if [[ $attach_attempted == 1 ]] && ! sudo -n /usr/bin/hdiutil detach "$root_dir/volume" >/dev/null; then
    # Only the disposable runner can now reclaim this area. Do not force a detach or delete its backing file.
    echo 'SC1404 result=unsupported reason=fixture-volume-not-detached' >&2
    exit 1
  fi
  sudo -n /bin/rm -f "$root_dir/fixture.dmg" "$root_dir/stage/fixture" "$root_dir/stage/gh" "$root_dir/fixture" \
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

brew=/opt/homebrew/bin/brew
export HOMEBREW_NO_AUTO_UPDATE=1
"$brew" info --json=v2 gh > "$build_dir/formula.json"
tag=$("$brew" ruby -e 'puts Utils::Bottles.tag')
bottle_sha=$(jq -er --arg tag "$tag" '.formulae[0].bottle.stable.files[$tag].sha256' "$build_dir/formula.json")
gh_version=$(jq -er '.formulae[0].versions.stable' "$build_dir/formula.json")
[[ $bottle_sha =~ ^[a-f0-9]{64}$ && $gh_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
"$brew" fetch --force --bottle-tag="$tag" gh
archive=$("$brew" --cache --bottle-tag="$tag" gh)
[[ $(sha256 "$archive") == "$bottle_sha" ]]
member=$(/usr/bin/tar -tf "$archive" | /usr/bin/awk -F/ 'NF==4 && $1=="gh" && $3=="bin" && $4=="gh" { print; count++ } END { exit(count!=1) }')
/usr/bin/tar -tvf "$archive" "$member" | /usr/bin/awk 'NR==1 { regular=($1 ~ /^-/) } END { exit(!regular || NR!=1) }'
/usr/bin/tar -xOf "$archive" "$member" > "$build_dir/gh"
/usr/bin/codesign --verify --strict "$build_dir/gh"
[[ $(/usr/bin/xcrun lipo -archs "$build_dir/gh") == arm64 ]]
gh_sha=$(sha256 "$build_dir/gh")
gh_uuid=$(/usr/bin/xcrun dwarfdump --uuid "$build_dir/gh" | /usr/bin/awk '{print toupper($2)}')
[[ ${gh_uuid//-/} =~ ^[A-F0-9]{32}$ ]]
if /usr/bin/xcrun otool -l "$build_dir/gh" | /usr/bin/grep -E 'cmd LC_RPATH$' >/dev/null; then
  echo 'SC1404 result=unsupported reason=gh-relative-library-search' >&2
  exit 1
fi
gh_direct_libraries=$(/usr/bin/xcrun otool -L "$build_dir/gh" | /usr/bin/awk 'NR>1 { print $1 }')
[[ -n $gh_direct_libraries ]]
while IFS= read -r library; do
  case "$library" in /usr/lib/* | /System/Library/*) ;; *) exit 1 ;; esac
done <<< "$gh_direct_libraries"

sudo -n /bin/chmod 0755 "$root_dir"
sudo -n /usr/bin/install -d -o root -g wheel -m 0755 "$root_dir/stage" "$root_dir/volume"
sudo -n /usr/bin/install -d -o nobody -g "$(id -gn nobody)" -m 0700 \
  "$root_dir/workspace" "$root_dir/outside" "$root_dir/home"
sudo -n /usr/bin/install -o root -g wheel -m 0555 "$build_dir/fixture" "$root_dir/stage/fixture"
sudo -n /usr/bin/install -o root -g wheel -m 0555 "$build_dir/gh" "$root_dir/stage/gh"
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

parse_mounted_device() {
  /usr/bin/python3 -c '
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
mounted_device() {
  sudo -n /usr/bin/hdiutil info -plist | parse_mounted_device
}
run_as_fixture_user() {
  sudo -n -u nobody -- /usr/bin/env -i PATH=/usr/bin:/bin HOME="$root_dir/home" "$@"
}

device_before=$(mounted_device)
if unprivileged_device=$(run_as_fixture_user /usr/bin/hdiutil info -plist 2>/dev/null | parse_mounted_device 2>/dev/null) &&
  [[ $unprivileged_device == "$device_before" ]]; then
  echo 'SC1404 unprivileged_backing_mapping=confirmed'
else
  echo 'SC1404 unprivileged_backing_mapping=unsupported'
fi
[[ $(sha256 "$executable") == "$expected_sha" ]]
/usr/bin/codesign --verify --strict "$executable"
/usr/bin/xcrun otool -L "$executable"
mount_before=$(run_as_fixture_user "$root_dir/fixture" "$image" "$mount_dir" "$executable")
[[ $mount_before == *" source=$device_before "* ]]
outside="$root_dir/outside/marker"
run_as_fixture_user /usr/bin/touch "$outside"
sudo -n /bin/rm "$outside"
output=$(/usr/bin/python3 .github/probes/macos-mount-lifecycle.py \
  "$root_dir" "$image" "$mount_dir" "$executable" "$device_before" "$uuid")
mount_after=$(run_as_fixture_user "$root_dir/fixture" "$image" "$mount_dir" "$executable")
[[ $mount_before == "$mount_after" && $mount_before == "${output%%$'\n'*}" ]]
[[ $device_before == "$(mounted_device)" && $(sha256 "$image") == "$image_sha" ]]
[[ $(sha256 "$executable") == "$expected_sha" ]]
run_as_fixture_user /bin/test -f "$root_dir/workspace/marker"
run_as_fixture_user /bin/test ! -e "$outside"
/usr/bin/printf '%s\n' "$output"
printf 'SC1404 fixture_sha256=%s image_sha256=%s result=synthetic-mounted-execution-confirmed\n' "$expected_sha" "$image_sha"

mounted_gh="$mount_dir/gh"
[[ $(sha256 "$mounted_gh") == "$gh_sha" ]]
/usr/bin/codesign --verify --strict "$mounted_gh"
gh_before=$(run_as_fixture_user "$root_dir/fixture" "$image" "$mount_dir" "$mounted_gh")
[[ $gh_before == *" source=$device_before "* ]]
observed_version=$(run_as_fixture_user "$root_dir/sandbox-runner" --exec workspace-write "$root_dir/workspace" \
  --protected-home "$root_dir/home" -- "$mounted_gh" --version)
[[ ${observed_version%%$'\n'*} == "gh version $gh_version "* ]]
printf 'SC1404 gh_version=%s official_bottle_sha256=%s gh_sha256=%s result=mounted-gh-version-confirmed\n' "$gh_version" "$bottle_sha" "$gh_sha"

# Set an observation-only flag after the sandbox wrapper's exec of a system binary.
diagnostic_version=$(run_as_fixture_user "$root_dir/sandbox-runner" --exec workspace-write "$root_dir/workspace" \
  --protected-home "$root_dir/home" -- /usr/bin/env DYLD_PRINT_LIBRARIES=1 "$mounted_gh" --version \
  2> "$build_dir/dyld.log")
[[ $diagnostic_version == "$observed_version" ]]
observed_libraries=$(/usr/bin/awk -v executable="$mounted_gh" -v expected_uuid="<$gh_uuid>" '
    /^dyld\[[0-9]+\]: <[^>]+> / {
      path=$NF
      if (path == executable) {
        if (toupper($2) != expected_uuid) exit 2
        matched_executable=1
        next
      }
      if (path !~ /^\/(usr\/lib|System\/Library)\//) {
        print "SC1404 result=unsupported reason=non-system-library-observed" > "/dev/stderr"
        exit 2
      }
      print path
    }
    END { if (!matched_executable) exit 2 }
  ' "$build_dir/dyld.log" | /usr/bin/sort -u)
[[ -n $observed_libraries ]]
while IFS= read -r library; do
  /usr/bin/grep -Fx "$library" <<< "$observed_libraries" >/dev/null
done <<< "$gh_direct_libraries"
gh_after=$(run_as_fixture_user "$root_dir/fixture" "$image" "$mount_dir" "$mounted_gh")
[[ $gh_before == "$gh_after" && $device_before == "$(mounted_device)" ]]
[[ $(sha256 "$mounted_gh") == "$gh_sha" && $(sha256 "$image") == "$image_sha" ]]
while IFS= read -r library; do
  printf 'SC1404 gh_loaded_library=%s\n' "$library"
done <<< "$observed_libraries"
printf 'SC1404 gh_live_executable_uuid=%s result=mounted-gh-system-library-observation-confirmed\n' "$gh_uuid"

# The observer released both descriptors. Finish with ordinary detach and prove the old path is gone.
sudo -n /usr/bin/hdiutil detach "$mount_dir" >/dev/null
attach_attempted=0
run_as_fixture_user /bin/test ! -e "$executable"
if run_as_fixture_user "$root_dir/fixture" "$image" "$mount_dir" "$executable" >/dev/null 2>&1; then
  echo 'SC1404 result=unsupported reason=detached-fixture-witness-still-valid' >&2
  exit 1
fi
printf 'SC1404 result=owned-readonly-mount-lifecycle-confirmed\n'
