#!/usr/bin/env bash
set -e

COVERAGE_FILE=${COVERAGE_FILE:-"coverage/coverage-summary.json"}
MIN_COVERAGE=${MIN_COVERAGE:-"70.0"}
MIN_BRANCH_COVERAGE=${MIN_BRANCH_COVERAGE:-"75.0"}

if [ ! -f "$COVERAGE_FILE" ]; then
    echo "Coverage file not found: $COVERAGE_FILE"
    exit 1
fi

# Extract coverage metrics, denominators, and source counts using jq
LINES_TOTAL=$(jq -r '.total.lines.total // 0' "$COVERAGE_FILE")
LINES_COVERED=$(jq -r '.total.lines.covered // 0' "$COVERAGE_FILE")
LINES_PCT=$(jq -r 'if .total.lines.pct == null then "N/A" else (.total.lines.pct | tostring) end' "$COVERAGE_FILE")

STMTS_TOTAL=$(jq -r '.total.statements.total // 0' "$COVERAGE_FILE")
STMTS_COVERED=$(jq -r '.total.statements.covered // 0' "$COVERAGE_FILE")
STMTS_PCT=$(jq -r 'if .total.statements.pct == null then "N/A" else (.total.statements.pct | tostring) end' "$COVERAGE_FILE")

FUNCS_TOTAL=$(jq -r '.total.functions.total // 0' "$COVERAGE_FILE")
FUNCS_COVERED=$(jq -r '.total.functions.covered // 0' "$COVERAGE_FILE")
FUNCS_PCT=$(jq -r 'if .total.functions.pct == null then "N/A" else (.total.functions.pct | tostring) end' "$COVERAGE_FILE")

BRNCH_TOTAL=$(jq -r '.total.branches.total // 0' "$COVERAGE_FILE")
BRNCH_COVERED=$(jq -r '.total.branches.covered // 0' "$COVERAGE_FILE")
BRNCH_PCT=$(jq -r 'if .total.branches.pct == null then "N/A" else (.total.branches.pct | tostring) end' "$COVERAGE_FILE")

RETAINED_SOURCES=$(jq -r '.total.metadata.retainedSourceCount // ([keys[] | select(. != "total")] | length)' "$COVERAGE_FILE")
DISCARDED_SOURCES=$(jq -r '.total.metadata.discardedSourceCount // 0' "$COVERAGE_FILE")

# Reject empty or unmeasured reports before publishing any PR comment
if [ "$RETAINED_SOURCES" -le 0 ] || [ "$LINES_TOTAL" -le 0 ] || [ "$LINES_PCT" = "N/A" ]; then
    echo "❌ Invalid coverage report: retainedSources=$RETAINED_SOURCES, measurableLines=$LINES_TOTAL. Refusing to publish fabricated percentages."
    exit 1
fi

format_metric_display() {
    local pct="$1"
    local total="$2"
    if [ "$total" -le 0 ] || [ "$pct" = "N/A" ]; then
        echo "N/A (no measurable items)"
    else
        echo "${pct}%"
    fi
}

LINES_DISPLAY=$(format_metric_display "$LINES_PCT" "$LINES_TOTAL")
STMTS_DISPLAY=$(format_metric_display "$STMTS_PCT" "$STMTS_TOTAL")
FUNCS_DISPLAY=$(format_metric_display "$FUNCS_PCT" "$FUNCS_TOTAL")
BRNCH_DISPLAY=$(format_metric_display "$BRNCH_PCT" "$BRNCH_TOTAL")

# Generate the markdown table for the comment
MARKDOWN_BODY=$(cat <<EOF
## 📊 Code Coverage Report

**Production sources:** ${RETAINED_SOURCES} retained (${DISCARDED_SOURCES} discarded)

| Metric | Coverage | Covered / Total |
|---|---|---|
| **Lines** | ${LINES_DISPLAY} | ${LINES_COVERED} / ${LINES_TOTAL} |
| **Statements** | ${STMTS_DISPLAY} | ${STMTS_COVERED} / ${STMTS_TOTAL} |
| **Functions** | ${FUNCS_DISPLAY} | ${FUNCS_COVERED} / ${FUNCS_TOTAL} |
| **Branches** | ${BRNCH_DISPLAY} | ${BRNCH_COVERED} / ${BRNCH_TOTAL} |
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
    echo "❌ Line coverage ($LINES_PCT%, $LINES_COVERED/$LINES_TOTAL) is below the minimum threshold ($MIN_COVERAGE%)."
    exit 1
fi
if [ "$BRNCH_TOTAL" -le 0 ] || [ "$BRNCH_PCT" = "N/A" ]; then
    echo "ℹ️ Branch coverage unavailable (0/0 measurable branches reported by runtime; skipping MIN_BRANCH_COVERAGE=${MIN_BRANCH_COVERAGE}% threshold instead of fabricating 100%)."
    echo "✅ Code coverage (Sources: $RETAINED_SOURCES, Lines: $LINES_PCT% [$LINES_COVERED/$LINES_TOTAL] >= $MIN_COVERAGE%, Branches: N/A [0/0]) meets minimum line threshold."
else
    if (( $(echo "$BRNCH_PCT < $MIN_BRANCH_COVERAGE" | bc -l) )); then
        echo "❌ Branch coverage ($BRNCH_PCT%, $BRNCH_COVERED/$BRNCH_TOTAL) is below the minimum threshold ($MIN_BRANCH_COVERAGE%)."
        exit 1
    fi
    echo "✅ Code coverage (Sources: $RETAINED_SOURCES, Lines: $LINES_PCT% [$LINES_COVERED/$LINES_TOTAL] >= $MIN_COVERAGE%, Branches: $BRNCH_PCT% [$BRNCH_COVERED/$BRNCH_TOTAL] >= $MIN_BRANCH_COVERAGE%) meets minimum thresholds."
fi
