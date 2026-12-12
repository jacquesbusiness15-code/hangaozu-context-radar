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
  DynamicTable,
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
 *   - row:      a light background (design token) for table rows
 *
 * xcss() styles must be created once at module level, not inside components.
 */
const SIGNAL_COLORS = {
  blocked: { lozenge: "removed", chart: "#C9372C", row: xcss({ backgroundColor: "color.background.danger", padding: "space.100", borderRadius: "border.radius" }) },
  overdue: { lozenge: "moved", chart: "#F5CD47", row: xcss({ backgroundColor: "color.background.warning", padding: "space.100", borderRadius: "border.radius" }) },
  stale: { lozenge: "inprogress", chart: "#0C66E4", row: xcss({ backgroundColor: "color.background.information", padding: "space.100", borderRadius: "border.radius" }) },
  orphan: { lozenge: "new", chart: "#6E5DC6", row: xcss({ backgroundColor: "color.background.discovery", padding: "space.100", borderRadius: "border.radius" }) },
};

/**
 * The "signals" the radar looks for. Each signal is a JQL fragment that is
 * combined with the chosen project. `reason` is the human explanation shown
 * next to each issue. Colours live in SIGNAL_COLORS.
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
    reason: "Waiting on another issue that blocks it",
  },
  {
    key: "overdue",
    label: "Overdue",
    jql: "duedate < startOfDay() AND resolution = EMPTY",
    reason: "Due date has passed and it is still open",
  },
  {
    key: "stale",
    label: "Stale",
    // A threshold of 0 flags ALL in-progress work at once (useful for demos
    // and for teams that review every open item daily).
    jql: staleDays > 0
      ? `statusCategory = "In Progress" AND updated <= -${staleDays}d`
      : 'statusCategory = "In Progress"',
    reason: staleDays > 0
      ? `In progress but untouched for ${staleDays}+ days`
      : "In progress (stale threshold is 0 days)",
  },
  {
    key: "orphan",
    label: "Unowned",
    // priority IN (Highest, High) uses Jira's default priority scheme names.
    jql: "assignee IS EMPTY AND priority IN (Highest, High) AND resolution = EMPTY",
    reason: "High priority but nobody is assigned",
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
        assignee: full.fields.assignee ? full.fields.assignee.displayName : null,
      };
    });
  });
};

/**
 * Turn the signals an issue matched into concrete, human "next step" advice.
 * This is the "context at the right moment" part: not only WHAT is wrong,
 * but WHAT TO DO and WHO TO TALK TO.
 *
 * Each step has a short bold `action` and a plain-text `detail`, which keeps
 * the table easy to scan.
 *
 * @returns {{action: string, detail: string}[]} one step per signal, most urgent first
 */
const buildNextSteps = (row) => {
  const { issue, signals: hits } = row;
  const owner = issue.fields.assignee ? issue.fields.assignee.displayName : null;
  const steps = [];

  hits.forEach((signal) => {
    switch (signal.key) {
      case "blocked":
        if (row.blockers && row.blockers.length > 0) {
          row.blockers.forEach((b) => {
            steps.push({
              action: `Unblock ${b.key}`,
              detail: b.assignee
                ? `${b.summary} is ${b.status}. Ask ${b.assignee} when it will be done.`
                : `${b.summary} is ${b.status} and has no owner. Assign it.`,
            });
          });
        } else {
          steps.push({ action: "Check the blocker", detail: "Agree who resolves the linked issue." });
        }
        break;
      case "overdue": {
        const lateDays = Math.floor((Date.now() - new Date(issue.fields.duedate).getTime()) / 86400000);
        const late = lateDays <= 1 ? "1 day" : `${lateDays} days`;
        steps.push({
          action: "Set a new date",
          detail: owner
            ? `${late} late. Agree a new date or smaller scope with ${owner}.`
            : `${late} late and nobody owns it. Pick an owner first.`,
        });
        break;
      }
      case "stale":
        steps.push(
          owner
            ? { action: `Check in with ${owner}`, detail: `Last update was ${daysAgo(issue.fields.updated)}.` }
            : { action: "Find a driver", detail: "Nobody is assigned. Assign it or move it back to To Do." }
        );
        break;
      case "orphan":
        steps.push({ action: "Assign an owner", detail: "High priority work needs someone responsible today." });
        break;
      default:
        break;
    }
  });

  return steps;
};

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

  // DynamicTable needs a header definition and rows of cells.
  const head = {
    cells: [
      { key: "issue", content: "Issue" },
      { key: "why", content: "Why it needs attention" },
      { key: "owner", content: "Owner" },
      { key: "next", content: "Suggested next step" },
      { key: "updated", content: "Last update" },
    ],
  };
  const tableRows = rows.map((row) => {
    const { issue, signals: hits } = row;
    // Signals are matched in order of severity (blocked, overdue, stale,
    // unowned), so hits[0] is the most serious problem. Its colour paints the row.
    const rowStyle = SIGNAL_COLORS[hits[0].key].row;

    // UI Kit's DynamicTable cannot colour a whole row, so we wrap every
    // cell's content in a coloured Box instead. Same colour on every cell
    // reads as a coloured row.
    const cell = (key, children) => ({
      key,
      content: <Box xcss={rowStyle}>{children}</Box>,
    });

    return {
      key: issue.key,
      cells: [
        cell(
          "issue",
          <Stack space="space.050">
            <Link href={`${siteUrl}/browse/${issue.key}`} openNewTab>
              <Strong>{issue.key}</Strong>
            </Link>
            <Text>
              <Strong>{issue.fields.summary}</Strong>
            </Text>
          </Stack>
        ),
        cell(
          "why",
          <Stack space="space.100">
            {hits.map((s) => (
              <Stack key={s.key} space="space.025">
                <Box>
                  <Lozenge appearance={SIGNAL_COLORS[s.key].lozenge} isBold>
                    {s.label}
                  </Lozenge>
                </Box>
                <Text>{s.reason}</Text>
              </Stack>
            ))}
          </Stack>
        ),
        cell(
          "owner",
          <Text>{issue.fields.assignee ? issue.fields.assignee.displayName : "Unassigned"}</Text>
        ),
        cell(
          "next",
          <Stack space="space.100">
            {buildNextSteps(row).map((step) => (
              <Stack key={step.action + step.detail} space="space.025">
                <Text>
                  <Strong>{step.action}</Strong>
                </Text>
                <Text>{step.detail}</Text>
              </Stack>
            ))}
          </Stack>
        ),
        cell("updated", <Text>{daysAgo(issue.fields.updated)}</Text>),
      ],
    };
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

      <DynamicTable head={head} rows={tableRows} rowsPerPage={10} />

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
