#!/usr/bin/env bash
set -euo pipefail

COVERAGE_FILE=${COVERAGE_FILE:-"coverage/coverage-summary.json"}
MIN_COVERAGE=${MIN_COVERAGE:-"70.0"}
MIN_BRANCH_COVERAGE=${MIN_BRANCH_COVERAGE:-"75.0"}
NODE_BIN=${NODE_BIN:-"node"}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
VALIDATOR_SCRIPT="${REPO_ROOT}/scripts/report-coverage.js"

if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
    echo "❌ Coverage comparison tool '${NODE_BIN}' is not available; refusing to pass coverage gate." >&2
    exit 1
fi

if [ ! -f "$VALIDATOR_SCRIPT" ]; then
    echo "❌ Coverage validator script not found: ${VALIDATOR_SCRIPT}" >&2
    exit 1
fi

MARKDOWN_TMP="$(mktemp)"
cleanup() {
    rm -f "$MARKDOWN_TMP"
}
trap cleanup EXIT

# Evaluate coverage validity and thresholds deterministically in Node first,
# keeping the quality gate verdict strictly independent of optional PR comments.
set +e
"$NODE_BIN" "$VALIDATOR_SCRIPT" \
    --file "$COVERAGE_FILE" \
    --min-lines "$MIN_COVERAGE" \
    --min-branches "$MIN_BRANCH_COVERAGE" \
    --write-markdown "$MARKDOWN_TMP"
GATE_EXIT=$?
set -e

# Only attempt the optional PR comment when a validated Markdown summary exists
# and we are running in a same-repository pull request context.
if [ -s "$MARKDOWN_TMP" ]; then
    if [ "${IS_SAME_REPO_PR:-true}" = "true" ] && [ -n "${PR_NUMBER:-}" ] && [ "${PR_NUMBER}" != "null" ]; then
        MARKDOWN_BODY="$(cat "$MARKDOWN_TMP")"
        echo "Checking for existing coverage comment on PR #$PR_NUMBER..."
        COMMENT_ID=$(gh api "repos/$GITHUB_REPOSITORY/issues/$PR_NUMBER/comments" --jq '.[] | select(.user.login == "github-actions[bot]" and (.body | startswith("## 📊 Code Coverage Report"))) | .id' | head -n 1 || true)

        if [ -n "$COMMENT_ID" ]; then
            echo "Updating existing comment #$COMMENT_ID..."
            gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/comments/$COMMENT_ID" -f body="$MARKDOWN_BODY" || echo "Failed to update comment."
        else
            echo "Posting new coverage comment to PR #$PR_NUMBER..."
            gh pr comment "$PR_NUMBER" --body "$MARKDOWN_BODY" || echo "Failed to post comment, check permissions."
        fi
    else
        echo "Skipping PR coverage comment (non-PR or fork PR context)."
    fi
fi

exit "$GATE_EXIT"
