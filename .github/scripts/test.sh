#!/usr/bin/env bash
# Offline integration check. No repository, real gh process or token needed.
set -euo pipefail
cd "$(dirname "$0")"
testdir=$(mktemp -d)
cargo build --quiet --locked --target-dir target
bin="$PWD/target/debug/publish"
unset GH_TOKEN GITHUB_TOKEN
export GITHUB_REF_NAME=v1.5.0 GITHUB_REPOSITORY=fixture/app
trap 'find "$testdir" -depth -delete' EXIT
cd "$testdir"
mkdir -p tools store bundles
export PATH="$testdir/tools:$PATH"
cat > tools/gh <<'MOCK'
#!/usr/bin/env bash
set -eu
test "$1" = release
shift
echo "$*" >> calls
case "$1" in
  list)
    if [ ! -f retried ]; then touch retried; exit 1; fi
    cat releases ;;
  view)
    if [ "$4" = isDraft ]; then echo '{"isDraft":false}'; exit; fi
    for f in store/*; do
      test -f "$f" || continue
      hash=$(openssl dgst -sha256 "$f" | awk '{print $NF}')
      jq -n --arg n "$(basename "$f")" --arg d "sha256:$hash" '{name:$n,digest:$d,state:"uploaded"}'
    done | jq -s '{assets:.}' ;;
  download)
    mkdir -p "$6"
    if [ "$2" = v1.4.0 ]; then
      echo '{"version":"1.3.0"}' > "$6/latest.json"
    elif [ "$CORRUPT" = 1 ] && [[ "$6" = */published ]]; then
      echo '{}' > "$6/latest.json"
    else cp store/latest.json "$6/latest.json"; fi ;;
  upload)
    shift 2
    for file in "$@"; do
      test "$file" = --clobber || cp "$file" store/
    done ;;
  create|edit|delete) ;;
  *) exit 42 ;;
esac
MOCK
chmod +x tools/gh
test "$(command -v gh)" = "$testdir/tools/gh"
export CORRUPT=0
jq -n '[4,3,2,1]|map({tagName:"v1.\(.).0",isDraft:false,isPrerelease:false,isLatest:(.==4)})' > releases
echo apk > bundles/app-release.apk
"$bin" android
test -s store/Keeps-android-v1.5.0.apk.sha256
grep -q '^edit v1.5.0 --draft=false --latest=true' calls
grep -q '1.3.0' store/latest.json
jq 'map(.isLatest=false)+[{tagName:"v1.5.0",isDraft:false,isLatest:true,isPrerelease:false}]' releases > new
mv new releases
"$bin" android
test "$(grep -c '^edit ' calls)" = 1
mkdir -p mac/bundle-macos-aarch64/nested
echo sample > mac/bundle-macos-aarch64/nested/test.dmg
mkdir -p mac/bundle-macos-x86_64/nested
echo sample > mac/bundle-macos-x86_64/nested/test.dmg
mkdir -p mac/bundle-macos-aarch64/nested
echo sample > mac/bundle-macos-aarch64/nested/test.app.tar.gz
echo signed > mac/bundle-macos-aarch64/nested/test.app.tar.gz.sig
mkdir -p mac/bundle-macos-x86_64/nested
echo sample > mac/bundle-macos-x86_64/nested/test.app.tar.gz
echo signed > mac/bundle-macos-x86_64/nested/test.app.tar.gz.sig
# Missing/empty signatures must stop the update before the first desktop upload.
sig=mac/bundle-macos-aarch64/nested/test.app.tar.gz.sig
mv "$sig" original.sig
: > "$sig"
if "$bin" macos; then exit 1; fi
test "$(grep -c '^upload ' calls)" = 1
mv original.sig "$sig"
if CORRUPT=1 "$bin" macos; then exit 1; fi
grep -q '1.3.0' store/latest.json
"$bin" macos
jq -e '.version=="1.5.0" and (.platforms|length==4) and (.platforms["darwin-aarch64"].url|endswith("apple-silicon.app.tar.gz"))' store/latest.json
uploads=$(grep -c '^upload ' calls)
"$bin" macos
test "$(grep -c '^upload ' calls)" = "$uploads"
"$bin" prune
grep '^delete ' calls | sort > pruned
printf '%s\n' 'delete v1.1.0 --cleanup-tag -y' 'delete v1.2.0 --cleanup-tag -y' | diff - pruned
echo 'Release fixture passed.'
