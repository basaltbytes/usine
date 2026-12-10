/**
 * The configuration capabilities as a server of this version answers them, as JSON: the harness
 * catalog, the streams with their CEL environments, and the other lists of the configuration forms.
 */
export const capabilitiesJson = {
  "harnesses": [
    "claude",
    "codex",
    "pi",
    "opencode"
  ],
  "harnessDetails": [
    {
      "id": "claude",
      "label": "Claude Code",
      "handoff": {
        "command": "claude --resume",
        "homeVariable": null,
        "gateway": true
      },
      "mark": {
        "light": {
          "viewBox": [
            0,
            0,
            94,
            94
          ],
          "paths": [
            {
              "d": "M18.7657 62.4437L37.1822 52.1167L37.4857 51.2122L37.1822 50.7085H36.2715L33.1852 50.5208L22.6615 50.2391L13.5545 49.8636L4.70044 49.3942L2.47428 48.9248L0.399902 46.1553L0.602281 44.794L2.47428 43.5266L5.15579 43.7613L11.0754 44.1837L19.98 44.794L26.4055 45.1695L35.9679 46.1553H37.4857L37.6881 45.545L37.1822 45.1695L36.7774 44.794L27.5692 38.5508L17.6021 31.9791L12.3908 28.1769L9.60812 26.2524L8.19147 24.4686L7.58433 20.5256L10.1141 17.7091L13.5545 17.9438L14.4146 18.1785L17.9056 20.8542L25.343 26.6279L35.0572 33.7629L36.4739 34.9364L37.0443 34.5514L37.1316 34.2792L36.4739 33.1996L31.212 23.6706L25.596 13.9539L23.0663 9.91695L22.4086 7.52296C22.1538 6.51831 22.0038 5.68714 22.0038 4.65957L24.8877 0.716544L26.5067 0.200195L30.4025 0.716544L32.0215 2.12477L34.4501 7.66379L38.3458 16.3478L44.4172 28.1769L46.188 31.6975L47.1493 34.9364L47.5035 35.9222H48.1106V35.3589L48.6166 28.6933L49.5273 20.5256L50.438 10.0108L50.7415 7.05356L52.2088 3.48605L55.1433 1.56148L57.42 2.64112L59.292 5.31674L59.039 7.05356L57.926 14.2824L55.7504 25.5952L54.3337 33.1996H55.1433L56.1046 32.2138L59.9497 27.1442L66.3752 19.0704L69.2085 15.8784L72.5478 12.3579L74.6728 10.668H78.7203L81.6548 15.0804L80.3394 19.6337L76.1906 24.8911L72.7502 29.3504L67.8172 35.9595L64.7562 41.2734L65.0307 41.7118L65.7681 41.6489L76.8989 39.255L82.9197 38.1753L90.1041 36.9549L93.3422 38.457L93.6963 40.006L92.4315 43.151L84.7411 45.0287L75.7353 46.8594L62.3244 50.0164L62.1759 50.1358L62.3512 50.3958L68.399 50.9432L70.9794 51.084H77.3037L89.0922 51.9759L92.1785 53.9944L93.9999 56.4822L93.6963 58.4068L88.9404 60.8008L82.5655 59.2987L67.6401 55.7312L62.5301 54.4638H61.8217V54.8862L66.0717 59.064L73.9139 66.1051L83.6786 75.2116L84.1845 77.4648L82.9197 79.2485L81.6042 79.0608L73.0032 72.5829L69.6639 69.6726L62.1759 63.3356H61.67V63.9928L63.3902 66.5276L72.5478 80.2812L73.0032 84.5059L72.3454 85.8672L69.9675 86.7121L67.3871 86.2427L61.9735 78.6852L56.4587 70.2359L52.0064 62.6315L51.4687 62.971L48.8189 91.2654L47.6047 92.7206L44.7714 93.8002L42.3934 92.0164L41.1286 89.1061L42.3934 83.3324L43.9113 75.8219L45.1255 69.8604L46.2386 62.4437L46.9184 59.9661L46.8583 59.8003L46.3153 59.8916L40.7238 67.5603L32.2239 79.0608L25.4948 86.2427L23.8758 86.8999L21.0931 85.4447L21.3461 82.863L22.9145 80.5629L32.2239 68.7338L37.8399 61.3641L41.4594 57.1337L41.4242 56.5218L41.2244 56.5048L16.489 72.6299L12.0873 73.1932L10.1647 71.4094L10.4176 68.4991L11.3283 67.5603L18.7657 62.4437Z",
              "fill": "#D97757",
              "opacity": 1,
              "fillRule": "nonzero"
            }
          ]
        },
        "dark": "light"
      },
      "ownTools": null
    },
    {
      "id": "codex",
      "label": "Codex",
      "handoff": {
        "command": "codex resume --",
        "homeVariable": "CODEX_HOME",
        "gateway": false
      },
      "mark": {
        "light": {
          "viewBox": [
            0,
            0,
            24,
            24
          ],
          "paths": [
            {
              "d": "M19.503 0H4.496A4.496 4.496 0 000 4.496v15.007A4.496 4.496 0 004.496 24h15.007A4.496 4.496 0 0024 19.503V4.496A4.496 4.496 0 0019.503 0z",
              "fill": "#FFFFFF",
              "opacity": 1,
              "fillRule": "nonzero"
            },
            {
              "d": "M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z",
              "fill": {
                "x1": 12,
                "y1": 3,
                "x2": 12,
                "y2": 21,
                "stops": [
                  {
                    "offset": 0,
                    "color": "#B1A7FF"
                  },
                  {
                    "offset": 0.5,
                    "color": "#7A9DFF"
                  },
                  {
                    "offset": 1,
                    "color": "#3941FF"
                  }
                ]
              },
              "opacity": 1,
              "fillRule": "nonzero"
            }
          ]
        },
        "dark": "light"
      },
      "ownTools": "Codex lists apply_patch, its code-mode exec and wait tools, and its MCP resource tools in every thread: its model catalog turns them on, and no thread setting short of replacing the catalog turns them off"
    },
    {
      "id": "pi",
      "label": "Pi",
      "handoff": null,
      "mark": {
        "light": {
          "viewBox": [
            0,
            0,
            560,
            560
          ],
          "paths": [
            {
              "d": "M420 280H280V140H0V0H420V280Z",
              "fill": "#111111",
              "opacity": 1,
              "fillRule": "nonzero"
            },
            {
              "d": "M560 560H420V280H560V560Z",
              "fill": "#111111",
              "opacity": 1,
              "fillRule": "nonzero"
            },
            {
              "d": "M140 560H0V140H140V280H280V420H140V560Z",
              "fill": "#111111",
              "opacity": 1,
              "fillRule": "nonzero"
            }
          ]
        },
        "dark": {
          "viewBox": [
            0,
            0,
            560,
            560
          ],
          "paths": [
            {
              "d": "M420 280H280V140H0V0H420V280Z",
              "fill": "#f6f6f6",
              "opacity": 1,
              "fillRule": "nonzero"
            },
            {
              "d": "M560 560H420V280H560V560Z",
              "fill": "#f6f6f6",
              "opacity": 1,
              "fillRule": "nonzero"
            },
            {
              "d": "M140 560H0V140H140V280H280V420H140V560Z",
              "fill": "#f6f6f6",
              "opacity": 1,
              "fillRule": "nonzero"
            }
          ]
        }
      },
      "ownTools": null
    },
    {
      "id": "opencode",
      "label": "OpenCode",
      "handoff": null,
      "mark": {
        "light": {
          "viewBox": [
            0,
            0,
            240,
            300
          ],
          "paths": [
            {
              "d": "M180 240H60V120H180V240Z",
              "fill": "#1F1F1F",
              "opacity": 0.2,
              "fillRule": "nonzero"
            },
            {
              "d": "M180 60H60V240H180V60ZM240 300H0V0H240V300Z",
              "fill": "#1F1F1F",
              "opacity": 1,
              "fillRule": "nonzero"
            }
          ]
        },
        "dark": {
          "viewBox": [
            0,
            0,
            240,
            300
          ],
          "paths": [
            {
              "d": "M180 240H60V120H180V240Z",
              "fill": "#EEEEEE",
              "opacity": 0.28,
              "fillRule": "nonzero"
            },
            {
              "d": "M180 60H60V240H180V60ZM240 300H0V0H240V300Z",
              "fill": "#EEEEEE",
              "opacity": 1,
              "fillRule": "nonzero"
            }
          ]
        }
      },
      "ownTools": null
    }
  ],
  "supervisorHarnesses": [
    "claude",
    "codex",
    "pi"
  ],
  "efforts": [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max"
  ],
  "pools": [
    {
      "id": "apiKeys",
      "label": "API keys",
      "billing": "metered",
      "windows": "none"
    },
    {
      "id": "claudePlan",
      "label": "Claude plan",
      "billing": "plan",
      "windows": "separately"
    },
    {
      "id": "chatgptPlan",
      "label": "ChatGPT plan",
      "billing": "plan",
      "windows": "together"
    }
  ],
  "formKinds": [
    "binding",
    "project",
    "agent",
    "loop",
    "worker",
    "repository",
    "settings"
  ],
  "streams": [
    {
      "name": "issue",
      "label": "Issues",
      "pullRequests": false,
      "labels": true,
      "settings": [],
      "environment": {
        "types": [
          {
            "name": "RepoContext",
            "fields": [
              {
                "name": "name",
                "type": "string",
                "nullable": false
              },
              {
                "name": "owner",
                "type": "string",
                "nullable": false
              },
              {
                "name": "url",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "Actor",
            "fields": [
              {
                "name": "login",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "LabelActor",
            "fields": [
              {
                "name": "login",
                "type": "string",
                "nullable": false
              },
              {
                "name": "type",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "LabelEvent",
            "fields": [
              {
                "name": "actor",
                "type": "LabelActor",
                "nullable": true
              },
              {
                "name": "createdAt",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "Label",
            "fields": [
              {
                "name": "name",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "Milestone",
            "fields": [
              {
                "name": "title",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "IssueType",
            "fields": [
              {
                "name": "name",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "Labels",
            "fields": [
              {
                "name": "totalCount",
                "type": "int",
                "nullable": false
              },
              {
                "name": "nodes",
                "type": "list<Label>",
                "nullable": false
              }
            ]
          },
          {
            "name": "Assignees",
            "fields": [
              {
                "name": "totalCount",
                "type": "int",
                "nullable": false
              },
              {
                "name": "nodes",
                "type": "list<Actor>",
                "nullable": false
              }
            ]
          },
          {
            "name": "IssueComment",
            "fields": [
              {
                "name": "author",
                "type": "Actor",
                "nullable": true
              },
              {
                "name": "body",
                "type": "string",
                "nullable": false
              },
              {
                "name": "createdAt",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "IssueComments",
            "fields": [
              {
                "name": "totalCount",
                "type": "int",
                "nullable": false
              },
              {
                "name": "nodes",
                "type": "list<IssueComment>",
                "nullable": false
              }
            ]
          },
          {
            "name": "PullRequestReference",
            "fields": [
              {
                "name": "number",
                "type": "int",
                "nullable": false
              },
              {
                "name": "state",
                "type": "string",
                "nullable": false
              },
              {
                "name": "isDraft",
                "type": "bool",
                "nullable": false
              },
              {
                "name": "url",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "PullRequestReferences",
            "fields": [
              {
                "name": "totalCount",
                "type": "int",
                "nullable": false
              },
              {
                "name": "nodes",
                "type": "list<PullRequestReference>",
                "nullable": false
              }
            ]
          },
          {
            "name": "IssuePayload",
            "fields": [
              {
                "name": "number",
                "type": "int",
                "nullable": false
              },
              {
                "name": "title",
                "type": "string",
                "nullable": false
              },
              {
                "name": "body",
                "type": "string",
                "nullable": false
              },
              {
                "name": "url",
                "type": "string",
                "nullable": false
              },
              {
                "name": "state",
                "type": "string",
                "nullable": false
              },
              {
                "name": "stateReason",
                "type": "string",
                "nullable": true
              },
              {
                "name": "createdAt",
                "type": "string",
                "nullable": false
              },
              {
                "name": "updatedAt",
                "type": "string",
                "nullable": false
              },
              {
                "name": "closedAt",
                "type": "string",
                "nullable": true
              },
              {
                "name": "author",
                "type": "Actor",
                "nullable": true
              },
              {
                "name": "issueType",
                "type": "IssueType",
                "nullable": true
              },
              {
                "name": "milestone",
                "type": "Milestone",
                "nullable": true
              },
              {
                "name": "labels",
                "type": "Labels",
                "nullable": false
              },
              {
                "name": "labelEvents",
                "type": "map<string,LabelEvent>",
                "nullable": false
              },
              {
                "name": "assignees",
                "type": "Assignees",
                "nullable": false
              },
              {
                "name": "comments",
                "type": "IssueComments",
                "nullable": false
              },
              {
                "name": "closedByPullRequestsReferences",
                "type": "PullRequestReferences",
                "nullable": false
              }
            ]
          }
        ],
        "variables": [
          {
            "name": "repo",
            "type": "RepoContext"
          },
          {
            "name": "item",
            "type": "IssuePayload"
          }
        ]
      }
    },
    {
      "name": "pr",
      "label": "Pull requests",
      "pullRequests": true,
      "labels": true,
      "settings": [],
      "environment": {
        "types": [
          {
            "name": "RepoContext",
            "fields": [
              {
                "name": "name",
                "type": "string",
                "nullable": false
              },
              {
                "name": "owner",
                "type": "string",
                "nullable": false
              },
              {
                "name": "url",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "Actor",
            "fields": [
              {
                "name": "login",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "LabelActor",
            "fields": [
              {
                "name": "login",
                "type": "string",
                "nullable": false
              },
              {
                "name": "type",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "LabelEvent",
            "fields": [
              {
                "name": "actor",
                "type": "LabelActor",
                "nullable": true
              },
              {
                "name": "createdAt",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "Label",
            "fields": [
              {
                "name": "name",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "Commit",
            "fields": [
              {
                "name": "oid",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "Labels",
            "fields": [
              {
                "name": "totalCount",
                "type": "int",
                "nullable": false
              },
              {
                "name": "nodes",
                "type": "list<Label>",
                "nullable": false
              }
            ]
          },
          {
            "name": "RequestedReviewer",
            "fields": [
              {
                "name": "login",
                "type": "string",
                "nullable": true
              }
            ]
          },
          {
            "name": "ReviewRequest",
            "fields": [
              {
                "name": "requestedReviewer",
                "type": "RequestedReviewer",
                "nullable": true
              }
            ]
          },
          {
            "name": "ReviewRequests",
            "fields": [
              {
                "name": "totalCount",
                "type": "int",
                "nullable": false
              },
              {
                "name": "nodes",
                "type": "list<ReviewRequest>",
                "nullable": false
              }
            ]
          },
          {
            "name": "Review",
            "fields": [
              {
                "name": "author",
                "type": "Actor",
                "nullable": true
              },
              {
                "name": "state",
                "type": "string",
                "nullable": false
              },
              {
                "name": "body",
                "type": "string",
                "nullable": false
              },
              {
                "name": "submittedAt",
                "type": "string",
                "nullable": true
              },
              {
                "name": "commit",
                "type": "Commit",
                "nullable": true
              }
            ]
          },
          {
            "name": "Reviews",
            "fields": [
              {
                "name": "totalCount",
                "type": "int",
                "nullable": false
              },
              {
                "name": "nodes",
                "type": "list<Review>",
                "nullable": false
              }
            ]
          },
          {
            "name": "ReviewThreadComment",
            "fields": [
              {
                "name": "author",
                "type": "Actor",
                "nullable": true
              },
              {
                "name": "body",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "ReviewThreadComments",
            "fields": [
              {
                "name": "totalCount",
                "type": "int",
                "nullable": false
              },
              {
                "name": "nodes",
                "type": "list<ReviewThreadComment>",
                "nullable": false
              }
            ]
          },
          {
            "name": "ReviewThread",
            "fields": [
              {
                "name": "isResolved",
                "type": "bool",
                "nullable": false
              },
              {
                "name": "isOutdated",
                "type": "bool",
                "nullable": false
              },
              {
                "name": "path",
                "type": "string",
                "nullable": false
              },
              {
                "name": "comments",
                "type": "ReviewThreadComments",
                "nullable": false
              }
            ]
          },
          {
            "name": "ReviewThreads",
            "fields": [
              {
                "name": "totalCount",
                "type": "int",
                "nullable": false
              },
              {
                "name": "nodes",
                "type": "list<ReviewThread>",
                "nullable": false
              }
            ]
          },
          {
            "name": "PullRequestComment",
            "fields": [
              {
                "name": "author",
                "type": "Actor",
                "nullable": true
              },
              {
                "name": "body",
                "type": "string",
                "nullable": false
              },
              {
                "name": "createdAt",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "PullRequestComments",
            "fields": [
              {
                "name": "totalCount",
                "type": "int",
                "nullable": false
              },
              {
                "name": "nodes",
                "type": "list<PullRequestComment>",
                "nullable": false
              }
            ]
          },
          {
            "name": "ClosingIssueReference",
            "fields": [
              {
                "name": "number",
                "type": "int",
                "nullable": false
              },
              {
                "name": "state",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "ClosingIssueReferences",
            "fields": [
              {
                "name": "totalCount",
                "type": "int",
                "nullable": false
              },
              {
                "name": "nodes",
                "type": "list<ClosingIssueReference>",
                "nullable": false
              }
            ]
          },
          {
            "name": "StatusCheckRollup",
            "fields": [
              {
                "name": "state",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "PullRequestPayload",
            "fields": [
              {
                "name": "number",
                "type": "int",
                "nullable": false
              },
              {
                "name": "title",
                "type": "string",
                "nullable": false
              },
              {
                "name": "body",
                "type": "string",
                "nullable": false
              },
              {
                "name": "url",
                "type": "string",
                "nullable": false
              },
              {
                "name": "state",
                "type": "string",
                "nullable": false
              },
              {
                "name": "isDraft",
                "type": "bool",
                "nullable": false
              },
              {
                "name": "merged",
                "type": "bool",
                "nullable": false
              },
              {
                "name": "createdAt",
                "type": "string",
                "nullable": false
              },
              {
                "name": "updatedAt",
                "type": "string",
                "nullable": false
              },
              {
                "name": "mergedAt",
                "type": "string",
                "nullable": true
              },
              {
                "name": "author",
                "type": "Actor",
                "nullable": true
              },
              {
                "name": "baseRefName",
                "type": "string",
                "nullable": false
              },
              {
                "name": "baseRefOid",
                "type": "string",
                "nullable": true
              },
              {
                "name": "headRefName",
                "type": "string",
                "nullable": false
              },
              {
                "name": "headRefOid",
                "type": "string",
                "nullable": false
              },
              {
                "name": "additions",
                "type": "int",
                "nullable": false
              },
              {
                "name": "deletions",
                "type": "int",
                "nullable": false
              },
              {
                "name": "changedFiles",
                "type": "int",
                "nullable": false
              },
              {
                "name": "reviewDecision",
                "type": "string",
                "nullable": true
              },
              {
                "name": "mergeable",
                "type": "string",
                "nullable": false
              },
              {
                "name": "mergeStateStatus",
                "type": "string",
                "nullable": false
              },
              {
                "name": "statusCheckRollup",
                "type": "StatusCheckRollup",
                "nullable": true
              },
              {
                "name": "labels",
                "type": "Labels",
                "nullable": false
              },
              {
                "name": "labelEvents",
                "type": "map<string,LabelEvent>",
                "nullable": false
              },
              {
                "name": "reviewRequests",
                "type": "ReviewRequests",
                "nullable": false
              },
              {
                "name": "reviews",
                "type": "Reviews",
                "nullable": false
              },
              {
                "name": "reviewThreads",
                "type": "ReviewThreads",
                "nullable": false
              },
              {
                "name": "comments",
                "type": "PullRequestComments",
                "nullable": false
              },
              {
                "name": "closingIssuesReferences",
                "type": "ClosingIssueReferences",
                "nullable": false
              }
            ]
          }
        ],
        "variables": [
          {
            "name": "repo",
            "type": "RepoContext"
          },
          {
            "name": "item",
            "type": "PullRequestPayload"
          }
        ]
      }
    },
    {
      "name": "schedule",
      "label": "Schedule",
      "pullRequests": false,
      "labels": false,
      "settings": [
        {
          "key": "cron",
          "label": "Cron",
          "help": "Five fields: minute, hour, day of month, month, day of week.",
          "input": {
            "_tag": "Text"
          },
          "required": true,
          "default": null
        },
        {
          "key": "tz",
          "label": "Time zone",
          "help": "An IANA time zone, such as Europe/Paris.",
          "input": {
            "_tag": "Text"
          },
          "required": false,
          "default": "UTC"
        }
      ],
      "environment": {
        "types": [
          {
            "name": "RepoContext",
            "fields": [
              {
                "name": "name",
                "type": "string",
                "nullable": false
              },
              {
                "name": "owner",
                "type": "string",
                "nullable": false
              },
              {
                "name": "url",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "Tick",
            "fields": [
              {
                "name": "scheduledAt",
                "type": "string",
                "nullable": false
              },
              {
                "name": "scheduledAtLocal",
                "type": "string",
                "nullable": false
              },
              {
                "name": "cron",
                "type": "string",
                "nullable": false
              },
              {
                "name": "tz",
                "type": "string",
                "nullable": false
              }
            ]
          },
          {
            "name": "SchedulePayload",
            "fields": [
              {
                "name": "tick",
                "type": "Tick",
                "nullable": false
              }
            ]
          }
        ],
        "variables": [
          {
            "name": "repo",
            "type": "RepoContext"
          },
          {
            "name": "item",
            "type": "SchedulePayload"
          }
        ]
      }
    }
  ],
  "workerKinds": [
    "local",
    "exe.dev",
    "ssh",
    "cloudflare"
  ],
  "keyedProviders": [
    {
      "id": "anthropic",
      "label": "Anthropic"
    },
    {
      "id": "openai",
      "label": "OpenAI"
    },
    {
      "id": "opencode-go",
      "label": "OpenCode Go"
    }
  ]
} as const;
