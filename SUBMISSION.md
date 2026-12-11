# Devpost submission draft — Hangaozu Context Radar

## Tagline
The right risks, in front of the right team, at the right moment, right on the Jira dashboard.

## Inspiration
Teams rarely miss deadlines because of one big failure. They miss them because of small signals
nobody noticed in time: a ticket quietly blocked by another, work in progress that has not moved
in a week, a due date that slipped, an urgent bug nobody owns. The context exists in Jira, but it
is spread across hundreds of issues.

## What it does
Hangaozu Context Radar is a Jira dashboard gadget. It scans a project for four risk signals
(Blocked, Overdue, Stale, Unowned). It shows one prioritised list where every issue carries a
plain-language reason it needs attention. Issues hitting several signals rise to the top. Counts
and a pie chart show where the risk is concentrated. Each team chooses which project to watch and
how many days without updates makes work "stale".

## How we built it
- Atlassian Forge, `jira:dashboardGadget` module, UI Kit (native render) for the view and edit screens.
- Jira REST API v3 enhanced JQL search (`/rest/api/3/search/jql`), called with `requestJira` as the user.
  The four searches run in parallel and their results are merged per issue.
- Least privilege: the only scope is `read:jira-work`. There is no backend, no data storage and no
  external calls, so the app is eligible for **Runs on Atlassian**.

## Challenges
- Writing signals with only built-in JQL so the app works on any Jira Cloud site with no setup.
- Making one failing check (for example a site with renamed priorities) degrade gracefully
  instead of breaking the whole gadget.

## Accomplishments
Real, actionable context in under a second, with zero configuration beyond picking a project, and
fully permission-aware.

## What we learned
How much leverage good JQL gives, and how Forge's user-scoped requests make security the default.

## What's next
- Pull in linked Confluence pages and Rovo summaries for each risky issue.
- More signals: reopened issues, scope creep within a sprint, and review bottlenecks.
- Trends over time, to show whether risk is going up or down.

## Built with
atlassian-forge, jira, forge-ui-kit, javascript, react, jql

## Category
Apps for Software Teams

## Testing instructions for judges
Add the "Hangaozu Context Radar" gadget to any Jira dashboard, click Edit, pick a project and save.
Sample issues for each signal are in the demo project <PROJECT KEY> on <SITE>.
