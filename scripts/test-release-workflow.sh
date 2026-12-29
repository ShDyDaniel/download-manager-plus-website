#!/bin/bash
# Runs the script of docs/releases-repo/release.yml here, with a pretend `gh` and `curl`, on what
# it must take and on what it must refuse. Nothing leaves this computer.
set -uo pipefail
cd "$(dirname "$0")/.."
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
ruby -ryaml -e 'puts YAML.load_file(ARGV[0])["jobs"]["release"]["steps"][0]["run"]' docs/releases-repo/release.yml > "$T/run.sh" || exit 1
mkdir "$T/bin" "$T/store"
cat > "$T/bin/gh" <<'S'
#!/bin/bash
case "$*" in
  "api repos/"*"--jq"*) [ "${THERE:-}" = broken ] && exit 1; [ -n "${THERE:-}" ] && printf '55\t%s\n' "$THERE"; exit 0 ;;
esac
echo "gh $*" >> "$LOG"
S
cat > "$T/bin/curl" <<'S'
#!/bin/bash
url="${@: -1}"; while [ $# -gt 1 ]; do [ "$1" = -o ] && out="$2"; shift; done
f="$STORE/$(basename "${url%%\?*}")"; [ -f "$f" ] && cp "$f" "$out"
S
command -v sha256sum >/dev/null || printf '#!/bin/bash\nexec shasum -a 256 "$@"\n' > "$T/bin/sha256sum"
chmod +x "$T/bin/"*
echo mac > "$T/store/Frameline-1.9.601-arm64.pkg"; echo win > "$T/store/Frameline-1.9.601-x64.exe"
S1=$(shasum -a 256 "$T/store/Frameline-1.9.601-arm64.pkg" | cut -c1-64); S2=$(shasum -a 256 "$T/store/Frameline-1.9.601-x64.exe" | cut -c1-64)
A=$(printf 'a%.0s' {1..32}); U="https://media.$A.r2.cloudflarestorage.com/release-staging/1.9.601-abc"; V="https://$A.r2.cloudflarestorage.com/media/release-staging/1.9.601-abc"
F1="{\"name\":\"Frameline-1.9.601-arm64.pkg\",\"sha256\":\"$S1\",\"url\":\"$U/Frameline-1.9.601-arm64.pkg?X-Amz-Signature=SECRET\"}"
F2="{\"name\":\"Frameline-1.9.601-x64.exe\",\"sha256\":\"$S2\",\"url\":\"$V/Frameline-1.9.601-x64.exe?X-Amz-Signature=SECRET\"}"
bad=0
try() { # what, expected (yes/no), version, files, [what already stands there: draft or not, and whose]
  local d; d=$(mktemp -d "$T/w.XXXX"); : > "$d/log"
  jq -n --arg v "$3" --arg f "$4" '{inputs:{id:"abc",version:$v,files:$f}}' > "$d/event.json"
  (cd "$d" && PATH="$T/bin:$PATH" STORE="$T/store" LOG="$d/log" THERE="${5:-}" GH_REPO=x/y GITHUB_EVENT_PATH="$d/event.json" bash "$T/run.sh") > "$d/said" 2>&1
  local code=$? opened=no; grep -q "release create" "$d/log" && opened=yes
  local ended=no; [ $code = 0 ] && ended=yes
  if [ "$opened$ended" = "$2$2" ] && ! grep -q SECRET "$d/said" && [ -z "$(find "$T" -name hacked)" ]; then echo "ok   $1: $(tail -1 "$d/said" | cut -c1-70)"; else echo "BAD  $1 (exit $code, opened $opened)"; cat "$d/said"; bad=1; fi
}
try "both files" yes 1.9.601 "[$F1,$F2]"
try "one file" yes 1.9.601 "[$F2]"
try "a version that is already out" no 1.9.601 "[$F1,$F2]" $'false\tsomebody'
try "a version that is already out, by this workflow" no 1.9.601 "[$F1,$F2]" $'false\tgithub-actions[bot]'
try "a draft that a person made" no 1.9.601 "[$F1,$F2]" $'true\tsomebody'
try "a draft this workflow left in the middle" yes 1.9.601 "[$F1,$F2]" $'true\tgithub-actions[bot]'
try "GitHub does not say what is there" no 1.9.601 "[$F1,$F2]" broken
try "a file that was changed on the way" no 1.9.601 "[$F1,${F2/$S2/$S1}]"
try "an address that is not our storage" no 1.9.601 "[${F1/r2.cloudflarestorage.com/evil.example}]"
try "our storage only as a part of another name" no 1.9.601 "[${F1/https:\/\/media/https://evil.example/media}]"
try "another place in our storage" no 1.9.601 "[${F1/release-staging/somebody}]"
try "a file name with a path" no 1.9.601 "[${F1/\"Frameline/\"../Frameline}]"
try "the files of another version" no 1.9.602 "[$F1]"
try "a file that is not there" no 1.9.601 "[$F1,${F2/x64.exe?X/none.exe?X}]"
try "no files" no 1.9.601 "[]"
try "three files" no 1.9.601 "[$F1,$F2,$F2]"
try "not a list" no 1.9.601 "hello"
try "a command instead of a version" no "\$(touch $T/hacked)" "[$F1]"
try "a command in a file name" no 1.9.601 "[${F1/\"Frameline-1.9.601-arm64.pkg\"/\"\$(touch hacked)\"}]"
exit $bad
