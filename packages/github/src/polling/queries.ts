const labelTimeline = (before: string) => `
  timelineItems(last: 100, before: ${before}, itemTypes: [LABELED_EVENT]) {
    pageInfo { hasPreviousPage startCursor }
    nodes {
      ... on LabeledEvent {
        actor { login type: __typename }
        createdAt
        label { name }
      }
    }
  }
`;

export const LABEL_EVENTS_QUERY = `
  query UsineLabelEvents($owner: String!, $name: String!, $number: Int!, $before: String!) {
    repository(owner: $owner, name: $name) {
      issueOrPullRequest(number: $number) {
        ... on Issue { ${labelTimeline("$before")} }
        ... on PullRequest { ${labelTimeline("$before")} }
      }
    }
  }
`;

export const ISSUE_PAYLOAD_QUERY = `
  query UsineIssuePayload($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      issue(number: $number) {
        number
        title
        body
        url
        state
        stateReason
        createdAt
        updatedAt
        closedAt
        author { login }
        issueType { name }
        milestone { title }
        ${labelTimeline("null")}
        labels(first: 50) {
          totalCount
          nodes { name }
        }
        assignees(first: 10) {
          totalCount
          nodes { login }
        }
        comments(last: 20) {
          totalCount
          nodes {
            author { login }
            body
            createdAt
          }
        }
        closedByPullRequestsReferences(first: 10, includeClosedPrs: true) {
          totalCount
          nodes {
            number
            state
            isDraft
            url
          }
        }
      }
    }
  }
`;

export const PULL_REQUEST_PAYLOAD_QUERY = `
  query UsinePullRequestPayload($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        number
        title
        body
        url
        state
        isDraft
        merged
        createdAt
        updatedAt
        mergedAt
        author { login }
        baseRefName
        baseRefOid
        headRefName
        headRefOid
        isCrossRepository
        additions
        deletions
        changedFiles
        reviewDecision
        mergeable
        mergeStateStatus
        statusCheckRollup { state }
        ${labelTimeline("null")}
        labels(first: 50) {
          totalCount
          nodes { name }
        }
        reviewRequests(first: 10) {
          totalCount
          nodes {
            requestedReviewer {
              ... on User { login }
            }
          }
        }
        reviews(last: 20) {
          totalCount
          nodes {
            author { login }
            state
            body
            submittedAt
            url
            commit { oid }
          }
        }
        reviewThreads(first: 50) {
          totalCount
          nodes {
            isResolved
            isOutdated
            path
            comments(first: 10) {
              totalCount
              nodes {
                author { login }
                body
              }
            }
          }
        }
        comments(last: 20) {
          totalCount
          nodes {
            author { login }
            body
            createdAt
          }
        }
        closingIssuesReferences(first: 10) {
          totalCount
          nodes {
            number
            state
          }
        }
      }
    }
  }
`;

/**
 * Returns a query for `count` issues of one repository by number: alias `i<k>` reads the issue
 * numbered `$n<k>`. A missing issue is null under its alias.
 */
export const issueStatusQuery = (count: number): string => {
  const indexes = Array.from({ length: count }, (_, index) => index);
  return `
  query UsineIssueStatus($owner: String!, $name: String!, ${indexes.map((index) => `$n${index}: Int!`).join(", ")}) {
    repository(owner: $owner, name: $name) {
      ${indexes.map((index) => `i${index}: issue(number: $n${index}) { state updatedAt }`).join("\n      ")}
    }
  }
`;
};
