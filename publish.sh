# Publishes every workspace whose version is not on npm yet, or only the named ones: ./publish.sh @deathbeam/pi-usage
set -eu
if [ "$#" -gt 0 ]; then
    unpublished="$*"
else
    unpublished=$(WORKSPACES="$(npm pkg get name version private --workspaces --include-workspace-root=false --json)" node --input-type=module <<'JS'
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
