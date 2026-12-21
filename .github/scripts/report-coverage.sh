#!/usr/bin/env bash
set -e

COVERAGE_FILE=${COVERAGE_FILE:-"coverage/coverage-summary.json"}
MIN_COVERAGE=${MIN_COVERAGE:-"70.0"}
MIN_BRANCH_COVERAGE=${MIN_BRANCH_COVERAGE:-"75.0"}

if [ ! -f "$COVERAGE_FILE" ]; then
    echo "Coverage file not found: $COVERAGE_FILE"
    exit 1
fi

# Extract coverage metrics using jq
LINES_PCT=$(jq -r '.total.lines.pct' "$COVERAGE_FILE")
STMTS_PCT=$(jq -r '.total.statements.pct' "$COVERAGE_FILE")
FUNCS_PCT=$(jq -r '.total.functions.pct' "$COVERAGE_FILE")
BRNCH_PCT=$(jq -r '.total.branches.pct' "$COVERAGE_FILE")

# Generate the markdown table for the comment
MARKDOWN_BODY=$(cat <<EOF
## 📊 Code Coverage Report

| Metric | Percentage |
|---|---|
| **Lines** | ${LINES_PCT}% |
| **Statements** | ${STMTS_PCT}% |
| **Functions** | ${FUNCS_PCT}% |
| **Branches** | ${BRNCH_PCT}% |
EOF
)

# Output for GitHub Actions log
echo "$MARKDOWN_BODY"

# Post the comment to the Pull Request if we are in a same-repository PR context
if [ "${IS_SAME_REPO_PR:-true}" = "true" ] && [ -n "$PR_NUMBER" ] && [ "$PR_NUMBER" != "null" ]; then
    echo "Checking for existing coverage comment on PR #$PR_NUMBER..."
    COMMENT_ID=$(gh api "repos/$GITHUB_REPOSITORY/issues/$PR_NUMBER/comments" --jq '.[] | select(.user.login == "github-actions[bot]" and (.body | startswith("## 📊 Code Coverage Report"))) | .id' | head -n 1)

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

# Fail the build if line or branch coverage drops below minimum thresholds
if (( $(echo "$LINES_PCT < $MIN_COVERAGE" | bc -l) )); then
    echo "❌ Line coverage ($LINES_PCT%) is below the minimum threshold ($MIN_COVERAGE%)."
    exit 1
fi
if (( $(echo "$BRNCH_PCT < $MIN_BRANCH_COVERAGE" | bc -l) )); then
    echo "❌ Branch coverage ($BRNCH_PCT%) is below the minimum threshold ($MIN_BRANCH_COVERAGE%)."
    exit 1
fi
echo "✅ Code coverage (Lines: $LINES_PCT% >= $MIN_COVERAGE%, Branches: $BRNCH_PCT% >= $MIN_BRANCH_COVERAGE%) meets minimum thresholds."
