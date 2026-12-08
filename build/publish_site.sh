#!/usr/bin/env bash
# Build the password-protected website and publish it with GitHub Pages.
#
#   build/publish_site.sh path/to/lied_analysis.xml
#
# The website is written to $SITE_DIR (default ~/lied-analysis-site), committed there, pushed to
# the GitHub repository lied-analysis-site of the logged-in gh account, and Pages is switched on.
# build_site.py asks for the password (or reads LIED_SITE_PASSWORD).
set -euo pipefail

xml="${1:?usage: build/publish_site.sh path/to/lied_analysis.xml}"
here="$(cd "$(dirname "$0")/.." && pwd)"
out="${SITE_DIR:-$HOME/lied-analysis-site}"
py="${PYTHON:-python3}"
owner="$(gh api user --jq .login)"
repo="lied-analysis-site"

"$py" "$here/build/build_site.py" "$xml" "$out"

cd "$out"
[ -d .git ] || git init -q -b main
git add -A
git commit -qm "Publish encrypted archive" || echo "Nothing changed since the last publish."

if gh repo view "$owner/$repo" >/dev/null 2>&1; then
  git remote get-url origin >/dev/null 2>&1 || git remote add origin "https://github.com/$owner/$repo.git"
  git push -q -u origin main
else
  gh repo create "$repo" --public --source . --remote origin --push \
    --description "Password-protected website of the Lied analysis collection (encrypted in the browser)"
fi

# Turn on Pages from the main branch (fails harmlessly if it is already on).
gh api -X POST "repos/$owner/$repo/pages" -f "source[branch]=main" -f "source[path]=/" >/dev/null 2>&1 || true
echo "Website: https://$owner.github.io/$repo/  (Pages may take a minute to show the new version)"
