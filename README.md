# Hangaozu Context Radar

A Jira dashboard gadget built on Atlassian Forge (UI Kit). It shows a team the work that
needs attention right now, and explains why each issue was flagged.

For a chosen project, the radar checks four signals:

| Signal  | Rule (JQL)                                                      |
|---------|-----------------------------------------------------------------|
| Blocked | Open issues linked as "is blocked by" another issue             |
| Overdue | Due date is in the past and the issue is unresolved             |
| Stale   | In progress and not updated for N days (configurable, default 5) |
| Unowned | Highest/High priority with no assignee                          |

An issue that trips several signals is listed once with every reason it matched, and the
most at-risk issues appear first. A pie chart shows where the risk sits.

## Architecture

- Module: `jira:dashboardGadget` with a native UI Kit view and edit screen (`src/frontend/index.jsx`).
- Data comes from `requestJira` (`@forge/bridge`), which runs as the signed-in user, so Jira's
  own permissions apply and users see only issues they are allowed to see.
- Scope: `read:jira-work` only. There is no backend, no storage and no egress. The app is eligible for
  Runs on Atlassian.

## Install & run

```
npm install
forge login
forge deploy --non-interactive -e development
forge install --non-interactive --upgrade --site <your-site>.atlassian.net --product jira --environment development
```

## Try it

1. In Jira, open **Dashboards → Create dashboard** (or open an existing one) and choose **Add gadget**.
2. Search for **Hangaozu Context Radar** and add it.
3. In the edit screen, pick a project, set "Stale after (days)" and click **Save**.
4. To see every signal fire, create issues that are: linked with "is blocked by", given a past
   due date, set In Progress (stale needs no update for N days, or set N to 1), and set to High
   priority with no assignee.
