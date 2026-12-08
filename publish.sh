# Publishes every workspace whose version is not on npm yet, or only the named ones: ./publish.sh @deathbeam/pi-usage
# ./publish.sh --status lists each workspace's local version against the registry and publishes nothing.
set -eu
workspaces=$(npm pkg get name version private --workspaces --include-workspace-root=false --json)
if [ "${1:-}" = "--status" ]; then
    WORKSPACES="$workspaces" node --input-type=module <<'JS'
const compare = (a, b) => {
    const [x, y] = [a, b].map((version) => version.split(".").map(Number));
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};
const packages = JSON.parse(process.env.WORKSPACES);
for (const { name, version, private: isPrivate } of Object.values(packages)) {
    if (isPrivate) continue;
    const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`);
    if (response.status === 404) {
        console.log(`${name}@${version}  unpublished (no package on npm)`);
        continue;
    }
    if (!response.ok) throw new Error(`Registry check failed for ${name}: HTTP ${response.status}`);
    const { versions, "dist-tags": tags } = await response.json();
    const latest = tags.latest;
    const state = versions[version]
        ? "published"
        : compare(version, latest) < 0
          ? `BEHIND npm (${latest} is out; bump past it)`
          : `unpublished (npm has ${latest})`;
    console.log(`${name}@${version}  ${state}`);
}
JS
    exit 0
fi
if [ "$#" -gt 0 ]; then
    unpublished="$*"
else
    unpublished=$(WORKSPACES="$workspaces" node --input-type=module <<'JS'
const packages = JSON.parse(process.env.WORKSPACES);
for (const { name, version, private: isPrivate } of Object.values(packages)) {
    if (isPrivate) continue;
    if (typeof name !== "string" || typeof version !== "string") throw new Error("Invalid workspace package");
    const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`, { method: "HEAD" });
    if (response.status === 404) console.log(name);
    else if (response.ok) console.error(`Skipping ${name}@${version}: already published`);
    else throw new Error(`Registry check failed for ${name}@${version}: HTTP ${response.status}`);
}
JS
    )
fi
if [ -z "$unpublished" ]; then
    echo 'All workspace versions are already published.'
    exit 0
fi
# pi-shared first: a package that depends on it must not publish before it is on npm.
case $unpublished in
    *@deathbeam/pi-shared*) unpublished="@deathbeam/pi-shared $(printf '%s\n' "$unpublished" | grep -v '^@deathbeam/pi-shared$' || true)" ;;
esac
authrc=$(mktemp)
trap 'rm -f "$authrc"' EXIT
printf '%s\n' '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}' > "$authrc"
npm whoami --userconfig "$authrc"
for workspace in $unpublished; do
    # The registry can answer 404 for a version for minutes after publishing it, so a repeat is a skip, not a failure.
    if ! output=$(npm publish --workspace "$workspace" --access public --userconfig "$authrc" 2>&1); then
        case $output in
            *[Cc]annot\ publish\ over*) echo "Skipping $workspace: already published" ;;
            *) printf '%s\n' "$output" >&2; exit 1 ;;
        esac
    else
        printf '%s\n' "$output"
    fi
done
