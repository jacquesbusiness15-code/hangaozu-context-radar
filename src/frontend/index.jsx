/**
 * Hangaozu Context Radar — Jira dashboard gadget (Forge UI Kit).
 *
 * WHAT IT DOES
 * ------------
 * Teams lose time because the important signals ("this is blocked", "nobody
 * has touched this in a week", "this is overdue", "this is urgent but nobody
 * owns it") are scattered across many issues. This gadget pulls those signals
 * together for one project and puts them in front of the team on their
 * dashboard, with a plain-language reason for every flagged issue.
 *
 * HOW IT WORKS
 * ------------
 * - The gadget has two entry points, both rendered by this one file:
 *     "edit" -> the configuration form (pick a project + staleness threshold)
 *     "view" -> the radar itself
 * - All Jira data is fetched from the frontend with `requestJira` from
 *   @forge/bridge. These calls run *as the current user*, so Jira enforces
 *   that user's permissions automatically: people only see issues they are
 *   allowed to see. No backend resolver or storage is needed.
 * - The only scope required is `read:jira-work` (see manifest.yml).
 */
import React, { useEffect, useState } from "react";
import ForgeReconciler, {
  Box,
  Button,
  EmptyState,
  FormFooter,
  FormSection,
  Heading,
  HelperMessage,
  Inline,
  Label,
  Link,
  Lozenge,
  PieChart,
  RequiredAsterisk,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Text,
  Textfield,
  useProductContext,
  xcss,
} from "@forge/react";
import { requestJira, view } from "@forge/bridge";

/* -------------------------------------------------------------------------- */
/*  Configuration constants                                                   */
/* -------------------------------------------------------------------------- */

/** Default number of days without updates before in-progress work is "stale". */
const DEFAULT_STALE_DAYS = 5;

/** How many issues to request per signal. Keeps the gadget fast on big projects. */
const MAX_RESULTS_PER_SIGNAL = 50;

/** Issue fields we need for display. Asking for fewer fields = faster responses. */
// "issuelinks" lets us see which issues block a blocked issue (for "Next step").
const ISSUE_FIELDS = ["summary", "status", "assignee", "priority", "updated", "duedate", "issuelinks"];

/**
 * One colour scheme per signal, used EVERYWHERE the signal appears so the
 * summary lozenges, the pie chart slices and the table rows always match:
 *   - lozenge:  the UI Kit Lozenge appearance (always rendered bold)
 *   - chart:    the hex colour of the bold lozenge, passed to the pie chart
 *   - row:      a very light background (design token) for the issue cards
 *   - text:     the text colour used to highlight this signal's key facts
 *
 * xcss() styles must be created once at module level, not inside components.
 */
const SIGNAL_COLORS = {
  blocked: { text: "color.text.danger", lozenge: "removed", chart: "#C9372C", row: xcss({ backgroundColor: "color.background.accent.red.subtlest", padding: "space.150", borderRadius: "border.radius" }) },
  overdue: { text: "color.text.warning", lozenge: "moved", chart: "#F5CD47", row: xcss({ backgroundColor: "color.background.accent.yellow.subtlest", padding: "space.150", borderRadius: "border.radius" }) },
  stale: { text: "color.text.information", lozenge: "inprogress", chart: "#0C66E4", row: xcss({ backgroundColor: "color.background.accent.blue.subtlest", padding: "space.150", borderRadius: "border.radius" }) },
  orphan: { text: "color.text.discovery", lozenge: "new", chart: "#6E5DC6", row: xcss({ backgroundColor: "color.background.accent.purple.subtlest", padding: "space.150", borderRadius: "border.radius" }) },
};

/**
 * The "signals" the radar looks for. Each signal is a JQL fragment that is
 * combined with the chosen project. Specific, per-issue explanations
 * are built in buildInsights(). Colours live in SIGNAL_COLORS.
 *
 * Every JQL here uses only built-in Jira fields/functions so it works on any
 * Jira Cloud site without custom setup.
 */
const buildSignals = (staleDays) => [
  {
    key: "blocked",
    label: "Blocked",
    // "is blocked by" is the inward name of Jira's default "Blocks" link type.
    jql: 'issueLinkType = "is blocked by" AND resolution = EMPTY',
  },
  {
    key: "overdue",
    label: "Overdue",
    jql: "duedate < startOfDay() AND resolution = EMPTY",
  },
  {
    key: "stale",
    label: "Stale",
    // A threshold of 0 flags ALL in-progress work at once (useful for demos
    // and for teams that review every open item daily).
    jql: staleDays > 0
      ? `statusCategory = "In Progress" AND updated <= -${staleDays}d`
      : 'statusCategory = "In Progress"',
  },
  {
    key: "orphan",
    label: "Unowned",
    // priority IN (Highest, High) uses Jira's default priority scheme names.
    jql: "assignee IS EMPTY AND priority IN (Highest, High) AND resolution = EMPTY",
  },
];

/* -------------------------------------------------------------------------- */
/*  Jira API helpers                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Run a JQL search with the enhanced search endpoint (/rest/api/3/search/jql).
 * (The older /rest/api/3/search endpoint has been removed from Jira Cloud.)
 *
 * @param {string} jql - the full JQL query
 * @returns {Promise<Array>} the list of issues returned by Jira
 */
const searchIssues = async (jql) => {
  const response = await requestJira("/rest/api/3/search/jql", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ jql, fields: ISSUE_FIELDS, maxResults: MAX_RESULTS_PER_SIGNAL }),
  });
  if (!response.ok) {
    // Surface Jira's own error text (e.g. invalid JQL) to help with debugging.
    const text = await response.text();
    throw new Error(`Jira search failed (${response.status}): ${text}`);
  }
  const body = await response.json();
  return body.issues || [];
};

/**
 * Fetch the projects the current user can browse, for the configuration dropdown.
 * Returns them in the { label, value } shape that UI Kit's Select expects.
 */
const fetchProjects = async () => {
  const response = await requestJira("/rest/api/3/project/search?maxResults=100&orderBy=name", {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`Could not load projects (${response.status})`);
  }
  const body = await response.json();
  return (body.values || []).map((p) => ({ label: `${p.name} (${p.key})`, value: p.key }));
};

/**
 * Run every signal for a project and merge the results.
 *
 * One issue can trip several signals (e.g. both overdue AND blocked). We keep
 * a single row per issue and collect all its reasons, so the team sees the
 * full picture in one place.
 *
 * Each signal runs independently: if one JQL fails (for example a site that
 * renamed its priorities), the others still show, and the failure is reported.
 */
const runRadar = async (projectKey, staleDays) => {
  const signals = buildSignals(staleDays);

  // Run all searches in parallel for speed. allSettled never throws.
  const results = await Promise.allSettled(
    signals.map((signal) =>
      searchIssues(`project = "${projectKey}" AND ${signal.jql} ORDER BY priority DESC, updated ASC`)
    )
  );

  const issuesByKey = new Map(); // issue key -> { issue, signals: [] }
  const counts = {}; // signal key -> number of matching issues
  const errors = []; // human-readable messages for signals that failed

  results.forEach((result, index) => {
    const signal = signals[index];
    if (result.status === "rejected") {
      counts[signal.key] = 0;
      errors.push(`${signal.label}: ${result.reason.message}`);
      return;
    }
    counts[signal.key] = result.value.length;
    result.value.forEach((issue) => {
      if (!issuesByKey.has(issue.key)) {
        issuesByKey.set(issue.key, { issue, signals: [] });
      }
      issuesByKey.get(issue.key).signals.push(signal);
    });
  });

  // Issues with the most signals first: those are the most at risk.
  const rows = Array.from(issuesByKey.values()).sort(
    (a, b) => b.signals.length - a.signals.length
  );

  // Enrich blocked issues with details about their blockers, so we can tell
  // the team exactly who to talk to. This is best-effort: if it fails, the
  // radar still shows, just without blocker details.
  try {
    await attachBlockers(rows);
  } catch (e) {
    errors.push(`Blocker details: ${e.message}`);
  }

  return { signals, counts, rows, errors };
};

/**
 * Find the open issues that block each flagged issue.
 *
 * In Jira, if issue A "is blocked by" issue B, then A's `issuelinks` field
 * contains a link whose type.inward is "is blocked by" and whose
 * `inwardIssue` is B. The embedded issue B only has summary/status, not the
 * assignee, so we fetch all blockers' assignees in ONE extra search.
 *
 * Mutates each row by adding `row.blockers` (an array, possibly empty).
 */
const attachBlockers = async (rows) => {
  const blockerKeys = new Set();
  rows.forEach((row) => {
    row.blockers = (row.issue.fields.issuelinks || [])
      .filter((link) => link.inwardIssue && link.type && link.type.inward === "is blocked by")
      .map((link) => link.inwardIssue)
      // Ignore blockers that are already Done: they no longer block anything.
      .filter((b) => !(b.fields && b.fields.status && b.fields.status.statusCategory &&
        b.fields.status.statusCategory.key === "done"));
    row.blockers.forEach((b) => blockerKeys.add(b.key));
  });

  if (blockerKeys.size === 0) return;

  const blockerIssues = await searchIssues(`key in (${Array.from(blockerKeys).join(",")})`);
  const byKey = new Map(blockerIssues.map((i) => [i.key, i]));

  rows.forEach((row) => {
    row.blockers = row.blockers.map((b) => {
      const full = byKey.get(b.key) || b;
      return {
        key: b.key,
        summary: full.fields.summary,
        status: full.fields.status ? full.fields.status.name : "Unknown",
        // Status category key ("new", "indeterminate", "done") drives the colour.
        statusCategory: full.fields.status && full.fields.status.statusCategory
          ? full.fields.status.statusCategory.key
          : "new",
        assignee: full.fields.assignee ? full.fields.assignee.displayName : null,
      };
    });
  });
};

/** Whole days between an ISO date and now (never negative). */
const daysSince = (isoDate) =>
  Math.max(0, Math.floor((Date.now() - new Date(isoDate).getTime()) / 86400000));

/** "Nov 12" style short date. */
const shortDate = (isoDate) =>
  new Date(isoDate).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/**
 * Turn the signals an issue matched into SPECIFIC, short insights.
 * This is the "context at the right moment" part: not only WHAT is wrong,
 * but the exact facts (which issue blocks it, how many days late...) and
 * WHAT TO DO / WHO TO TALK TO.
 *
 * Each line is a list of "parts" that <RichText> renders as ONE sentence
 * (so everything stays aligned), with the specific values highlighted:
 *   "plain text"                                 -> normal text
 *   { hl: "30 days overdue", color: "color.text.danger" } -> bold coloured phrase
 *   { issueKey: "DEMO-5", label: "Design mockups" }       -> bold link to the issue
 *   { status: "To Do", category: "new" }                  -> bold, coloured by stage
 *
 * @returns {{signal: object, reason: Array, next: Array}[]}
 */
const buildInsights = (row) => {
  const { issue, signals: hits } = row;
  const owner = issue.fields.assignee ? issue.fields.assignee.displayName : null;
  const status = issue.fields.status || {};
  const statusPart = {
    status: status.name || "Unknown",
    category: status.statusCategory ? status.statusCategory.key : "new",
  };
  const person = (name) => ({ hl: name, color: "color.text" });
  const insights = [];

  hits.forEach((signal) => {
    const color = SIGNAL_COLORS[signal.key].text;
    switch (signal.key) {
      case "blocked":
        if (row.blockers && row.blockers.length > 0) {
          // One insight per blocking issue, each naming the exact blocker.
          row.blockers.forEach((b) => {
            insights.push({
              signal,
              reason: [
                "Blocked by",
                { issueKey: b.key, label: b.summary },
                "which is",
                { status: b.status, category: b.statusCategory },
              ],
              next: b.assignee
                ? ["Ask", person(b.assignee), "when", { issueKey: b.key }, "will be done"]
                : [{ issueKey: b.key }, "has", { hl: "no owner", color }, "so assign it first"],
            });
          });
        } else {
          insights.push({
            signal,
            reason: [{ hl: "Blocked by a linked issue", color }],
            next: ["Agree who resolves the linked issue"],
          });
        }
        break;
      case "overdue": {
        const days = Math.max(1, daysSince(issue.fields.duedate));
        insights.push({
          signal,
          reason: [
            { hl: `${days} day${days === 1 ? "" : "s"} overdue`, color },
            "· due",
            { hl: shortDate(issue.fields.duedate), color: "color.text" },
          ],
          next: owner
            ? ["Set a new date or smaller scope with", person(owner)]
            : ["Pick an owner, then a realistic new date"],
        });
        break;
      }
      case "stale": {
        const idle = daysSince(issue.fields.updated);
        insights.push({
          signal,
          reason: [
            { hl: idle === 0 ? "Updated today" : `No update for ${idle} day${idle === 1 ? "" : "s"}`, color },
            "while",
            statusPart,
          ],
          next: owner
            ? ["Check in with", person(owner), "and ask what is slowing it down"]
            : ["Assign a driver or move it back to To Do"],
        });
        break;
      }
      case "orphan": {
        const priority = issue.fields.priority ? issue.fields.priority.name : "High";
        insights.push({
          signal,
          reason: [{ hl: `${priority} priority`, color: "color.text.danger" }, "with", { hl: "no owner", color }],
          next: ["Assign an owner today"],
        });
        break;
      }
      default:
        break;
    }
  });

  return insights;
};

/** Jira status category -> text colour (grey To Do, blue In Progress, green Done). */
const STATUS_COLOR = { new: "color.text.subtle", indeterminate: "color.text.information", done: "color.text.success" };

/**
 * Render a list of parts (see buildInsights) as ONE sentence.
 * Using nested <Text> (instead of separate boxes) keeps every word on the
 * same baseline, so lines wrap and align like normal text.
 */
const RichText = ({ parts, siteUrl }) => (
  <Text>
    {parts.map((part, i) => {
      const space = i < parts.length - 1 ? " " : "";
      if (typeof part === "string") {
        return `${part}${space}`;
      }
      if (part.issueKey) {
        return (
          <React.Fragment key={i}>
            <Link href={`${siteUrl}/browse/${part.issueKey}`} openNewTab>
              <Strong>{part.label ? `${part.issueKey} ${part.label}` : part.issueKey}</Strong>
            </Link>
            {space}
          </React.Fragment>
        );
      }
      if (part.status) {
        return (
          <React.Fragment key={i}>
            <Text weight="bold" color={STATUS_COLOR[part.category] || "color.text.subtle"}>
              {part.status}
            </Text>
            {space}
          </React.Fragment>
        );
      }
      return (
        <React.Fragment key={i}>
          <Text weight="bold" color={part.color || "color.text"}>
            {part.hl}
          </Text>
          {space}
        </React.Fragment>
      );
    })}
  </Text>
);

/** How many issue cards to show before the "Show all" button. */
const CARDS_SHOWN_AT_FIRST = 10;

/* -------------------------------------------------------------------------- */
/*  Small formatting helpers                                                  */
/* -------------------------------------------------------------------------- */

/** "3 days ago" style text from an ISO date string. */
const daysAgo = (isoDate) => {
  if (!isoDate) return "—";
  const days = Math.floor((Date.now() - new Date(isoDate).getTime()) / 86400000);
  if (days <= 0) return "today";
  return days === 1 ? "1 day ago" : `${days} days ago`;
};

/* -------------------------------------------------------------------------- */
/*  Edit (configuration) view                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Shown when a user adds the gadget or clicks "Edit" on it.
 * `view.submit(config)` saves the config; Jira then shows the View entry point
 * and passes the saved values in `context.extension.gadgetConfiguration`.
 */
const Edit = ({ initialConfig }) => {
  const [projects, setProjects] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [projectKey, setProjectKey] = useState(initialConfig.projectKey || null);
  const [staleDays, setStaleDays] = useState(String(initialConfig.staleDays ?? DEFAULT_STALE_DAYS));

  // Load the project list once, when the form first appears.
  useEffect(() => {
    fetchProjects().then(setProjects).catch((e) => setLoadError(e.message));
  }, []);

  const staleDaysNumber = parseInt(staleDays, 10);
  const isValid = Boolean(projectKey) && Number.isInteger(staleDaysNumber) && staleDaysNumber >= 0;

  const save = () => view.submit({ projectKey, staleDays: staleDaysNumber });

  if (loadError) {
    return <SectionMessage appearance="error" title="Could not load projects"><Text>{loadError}</Text></SectionMessage>;
  }
  if (!projects) {
    return <Spinner label="Loading projects" />;
  }

  return (
    <Stack space="space.200">
      <FormSection>
        <Label labelFor="project">
          Project
          <RequiredAsterisk />
        </Label>
        <Select
          inputId="project"
          options={projects}
          value={projects.find((p) => p.value === projectKey) || null}
          onChange={(option) => setProjectKey(option ? option.value : null)}
          placeholder="Choose a project to watch"
        />
        <Label labelFor="staleDays">
          Stale after (days)
          <RequiredAsterisk />
        </Label>
        <Textfield id="staleDays" type="number" value={staleDays} onChange={(e) => setStaleDays(e.target.value)} />
        <HelperMessage>In-progress issues not updated for this many days are flagged as stale. Use 0 to flag all in-progress work.</HelperMessage>
      </FormSection>
      <FormFooter>
        <Button appearance="primary" isDisabled={!isValid} onClick={save}>
          Save
        </Button>
      </FormFooter>
    </Stack>
  );
};

/* -------------------------------------------------------------------------- */
/*  View (radar) entry point                                                  */
/* -------------------------------------------------------------------------- */

const Radar = ({ config, siteUrl }) => {
  const [state, setState] = useState({ loading: true, data: null, error: null });
  // Changing this number re-runs the effect below = a manual "Refresh".
  const [refreshToken, setRefreshToken] = useState(0);
  // Whether to show every card or only the first CARDS_SHOWN_AT_FIRST.
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    setState({ loading: true, data: null, error: null });
    // "??" (not "||") so that a saved value of 0 is respected.
    runRadar(config.projectKey, config.staleDays ?? DEFAULT_STALE_DAYS)
      .then((data) => setState({ loading: false, data, error: null }))
      .catch((e) => setState({ loading: false, data: null, error: e.message }));
  }, [config.projectKey, config.staleDays, refreshToken]);

  if (state.loading) {
    return <Spinner label="Scanning project" />;
  }
  if (state.error) {
    return <SectionMessage appearance="error" title="Radar failed"><Text>{state.error}</Text></SectionMessage>;
  }

  const { signals, counts, rows, errors } = state.data;

  // All clear: celebrate it, that's useful context too.
  if (rows.length === 0 && errors.length === 0) {
    return (
      <EmptyState
        header={`All clear in ${config.projectKey}`}
        description="Nothing is blocked, overdue, stale or unowned right now."
      />
    );
  }

  // Data for the pie chart: one slice per signal that has at least one issue.
  const chartData = signals
    .filter((s) => counts[s.key] > 0)
    .map((s) => ({ signal: s.label, count: counts[s.key] }));

  // One card per issue. Cards stack vertically, so they stay readable even
  // when the gadget is narrow (a wide table would squash its columns).
  const visibleRows = showAll ? rows : rows.slice(0, CARDS_SHOWN_AT_FIRST);
  const cards = visibleRows.map((row) => {
    const { issue, signals: hits } = row;
    const insights = buildInsights(row);
    const owner = issue.fields.assignee ? issue.fields.assignee.displayName : "Unassigned";

    // Signals are matched in order of severity (blocked, overdue, stale,
    // unowned), so hits[0] is the most serious problem. Its colour paints the card.
    return (
      <Box key={issue.key} xcss={SIGNAL_COLORS[hits[0].key].row}>
        <Stack space="space.100">
          {/* Title line: issue key (link), summary and its current stage */}
          <RichText
            siteUrl={siteUrl}
            parts={[
              { issueKey: issue.key, label: issue.fields.summary },
              {
                status: issue.fields.status ? issue.fields.status.name : "Unknown",
                category: issue.fields.status && issue.fields.status.statusCategory
                  ? issue.fields.status.statusCategory.key
                  : "new",
              },
            ]}
          />

          {/* Why: problem label + the specific facts, highlighted */}
          {insights.map((insight, i) => (
            <Inline key={`why-${i}`} space="space.100" shouldWrap alignBlock="center">
              <Lozenge appearance={SIGNAL_COLORS[insight.signal.key].lozenge} isBold>
                {insight.signal.label}
              </Lozenge>
              <RichText siteUrl={siteUrl} parts={insight.reason} />
            </Inline>
          ))}

          {/* Next step, with names and issue keys highlighted */}
          {insights.map((insight, i) => (
            <RichText key={`next-${i}`} siteUrl={siteUrl} parts={[{ hl: "Next:", color: "color.text" }, ...insight.next]} />
          ))}

          {/* Meta line */}
          <RichText
            siteUrl={siteUrl}
            parts={["Owner:", { hl: owner, color: "color.text" }, "· Updated", { hl: daysAgo(issue.fields.updated), color: "color.text" }]}
          />
        </Stack>
      </Box>
    );
  });

  return (
    <Stack space="space.200">
      <Inline spread="space-between" alignBlock="center">
        <Heading size="small">
          {rows.length === 1 ? "1 issue needs" : `${rows.length} issues need`} attention in {config.projectKey}
        </Heading>
        <Button appearance="subtle" onClick={() => setRefreshToken((n) => n + 1)}>
          Refresh
        </Button>
      </Inline>

      {/* Quick counts per signal */}
      <Inline space="space.100" shouldWrap>
        {signals.map((s) => (
          <Box key={s.key}>
            <Lozenge appearance={SIGNAL_COLORS[s.key].lozenge} isBold>
              {s.label}: {counts[s.key]}
            </Lozenge>
          </Box>
        ))}
      </Inline>

      {errors.length > 0 && (
        <SectionMessage appearance="warning" title="Some checks could not run">
          {errors.map((msg) => (
            <Text key={msg}>{msg}</Text>
          ))}
        </SectionMessage>
      )}

      {chartData.length > 0 && (
        <PieChart
          data={chartData}
          colorAccessor="signal"
          labelAccessor="signal"
          valueAccessor="count"
          // Map each slice to the same colour as its lozenge.
          colorPalette={signals.map((s) => ({ key: s.label, value: SIGNAL_COLORS[s.key].chart }))}
          // One issue can match several signals, so it is counted once per
          // signal here. The chart shows PROBLEMS, while the heading counts ISSUES.
          title="Problems by type (a task can count more than once)"
        />
      )}

      <Stack space="space.100">{cards}</Stack>

      {rows.length > CARDS_SHOWN_AT_FIRST && (
        <Button appearance="subtle" onClick={() => setShowAll(!showAll)}>
          {showAll ? "Show fewer" : `Show all ${rows.length}`}
        </Button>
      )}

      <Text>
        <Strong>Tip:</Strong> start with issues that show more than one signal. They are the most at risk.
      </Text>
    </Stack>
  );
};

/* -------------------------------------------------------------------------- */
/*  Root component: choose between Edit and View                              */
/* -------------------------------------------------------------------------- */

const App = () => {
  // useProductContext gives us the gadget config, entry point and site URL.
  // It is undefined on the very first render, while Forge loads it.
  const context = useProductContext();
  if (!context) {
    return <Spinner label="Loading" />;
  }

  const config = context.extension.gadgetConfiguration || {};

  if (context.extension.entryPoint === "edit") {
    return <Edit initialConfig={config} />;
  }

  // Not configured yet: guide the user to the Edit screen.
  if (!config.projectKey) {
    return (
      <EmptyState
        header="Pick a project to watch"
        description="Open this gadget's menu and choose Edit to select a project."
      />
    );
  }

  return <Radar config={config} siteUrl={context.siteUrl} />;
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
