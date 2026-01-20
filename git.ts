#!/usr/bin/env bun

// Types
interface Args {
  out: string;
  includeArchived: boolean;
  since: string | null;
  until: string | null;
  sleepMs: number;
  types: ExportType[];
}

type ExportType = "commits" | "merge_requests" | "issues" | "events";

interface GitLabProject {
  id: number;
  name: string;
  path_with_namespace: string;
  archived: boolean;
  web_url: string;
}

interface GitLabCommit {
  id: string;
  short_id: string;
  title: string;
  message: string;
  author_name: string;
  author_email: string;
  committer_name: string;
  committer_email: string;
  authored_date: string;
  committed_date: string;
  web_url: string;
}

interface GitLabMergeRequest {
  id: number;
  iid: number;
  title: string;
  description: string;
  state: string;
  merged_at: string | null;
  created_at: string;
  updated_at: string;
  author: { username: string; name: string };
  web_url: string;
  source_branch: string;
  target_branch: string;
}

interface GitLabIssue {
  id: number;
  iid: number;
  title: string;
  description: string;
  state: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  author: { username: string; name: string };
  web_url: string;
  labels: string[];
}

interface GitLabEvent {
  id: number;
  action_name: string;
  target_type: string | null;
  target_title: string | null;
  created_at: string;
  push_data?: {
    commit_count: number;
    action: string;
    ref_type: string;
    commit_title: string;
  };
  note?: { body: string };
}

interface FetchResult<T> {
  data: T;
  headers: Headers;
}

function die(msg: string, code = 1): never {
  console.error(`ERROR: ${msg}`);
  process.exit(code);
}

function requiredEnv(name: string): string {
  const v = Bun.env[name];
  if (!v) die(`Missing required env var ${name}`);
  return v;
}

function sleep(ms: number): Promise<void> {
  return Bun.sleep(ms);
}

const VALID_TYPES: ExportType[] = ["commits", "merge_requests", "issues", "events"];

function parseArgs(argv: string[]): Args {
  const args: Args = {
    out: "",
    includeArchived: false,
    since: null,
    until: null,
    sleepMs: 0,
    types: ["commits"],
  };

  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") args.out = argv[++i] || "";
    else if (a === "--include-archived") args.includeArchived = true;
    else if (a === "--since") args.since = argv[++i] || null;
    else if (a === "--until") args.until = argv[++i] || null;
    else if (a === "--sleep-ms") args.sleepMs = Number(argv[++i] || "0");
    else if (a === "--types") {
      const typesStr = argv[++i] || "";
      args.types = typesStr.split(",").map((t) => t.trim()) as ExportType[];
      for (const t of args.types) {
        if (!VALID_TYPES.includes(t)) {
          die(`Invalid type: ${t}. Valid types: ${VALID_TYPES.join(", ")}`);
        }
      }
    } else if (a === "--help" || a === "-h") {
      console.log(`
GitLab History Archiver - Export your GitLab activity

Usage:
  bun index.ts --out <file.json|file.csv> [options]

Options:
  --out <file>           Output file (.json or .csv)
  --types <types>        Comma-separated: commits,merge_requests,issues,events (default: commits)
  --since <ISO-date>     Filter activity after this date
  --until <ISO-date>     Filter activity before this date
  --include-archived     Include archived projects
  --sleep-ms <ms>        Delay between API calls (rate limiting)
  --help, -h             Show this help

Environment Variables:
  GITLAB_URL             Your GitLab instance URL (required)
  GITLAB_TOKEN           Personal access token (required)
  AUTHOR_EMAIL           Your email for commit filtering (required for commits)
  GITLAB_USERNAME        Your username for MR/issue filtering (required for merge_requests/issues)

Examples:
  bun index.ts --out history.json --types commits,merge_requests,issues,events
  bun index.ts --out commits.csv --since 2024-01-01 --until 2024-12-31
`);
      process.exit(0);
    } else {
      die(`Unknown arg: ${a}. Use --help for usage.`);
    }
  }

  if (!args.out) {
    die(`Usage: bun index.ts --out output.json [--types commits,merge_requests,issues,events] [--since ISO] [--until ISO] [--sleep-ms 200] [--include-archived]`);
  }

  return args;
}

function toQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    usp.set(k, String(v));
  }
  return usp.toString();
}

async function gitlabFetchJson<T>(url: string, token: string): Promise<FetchResult<T>> {
  while (true) {
    const res = await fetch(url, {
      headers: {
        "PRIVATE-TOKEN": token,
        "User-Agent": "gitlab-history-archiver/2.0",
      },
    });

    if (res.status === 429) {
      const ra = res.headers.get("retry-after");
      const waitMs = ra ? Math.ceil(Number(ra) * 1000) : 2000;
      console.error(`Rate limited, waiting ${waitMs}ms...`);
      await sleep(waitMs);
      continue;
    }

    if (res.status === 403) {
      console.error(`  Skipping (403 Forbidden): ${url.split("?")[0]}`);
      return { data: [] as T, headers: res.headers };
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      die(`Request failed ${res.status} for ${url}\n${text.slice(0, 800)}`);
    }

    const data = (await res.json()) as T;
    return { data, headers: res.headers };
  }
}

async function getAllPages<T>(
  baseUrl: string,
  token: string,
  params: Record<string, string | number | boolean | null | undefined>
): Promise<T[]> {
  const out: T[] = [];
  let page = 1;

  while (true) {
    const q = toQuery({ ...params, page });
    const url = `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}${q}`;

    const { data, headers } = await gitlabFetchJson<T[]>(url, token);
    if (!Array.isArray(data)) die(`Expected array response from ${url}`);

    out.push(...data);

    const totalPages = headers.get("x-total-pages");
    const total = headers.get("x-total");
    if (totalPages && Number(totalPages) > 1) {
      console.error(`    Page ${page}/${totalPages} (${out.length}/${total} items)`);
    }

    const nextPage = headers.get("x-next-page");
    if (!nextPage) break;
    const np = String(nextPage).trim();
    if (!np) break;
    page = Number(np);
    if (!Number.isFinite(page) || page <= 0) break;
  }

  return out;
}

// Normalizers for different data types
function normalizeCommit(project: GitLabProject, commit: GitLabCommit) {
  return {
    type: "commit" as const,
    project_id: project.id,
    project_name: project.name,
    project_path: project.path_with_namespace,
    id: commit.id,
    short_id: commit.short_id,
    title: commit.title,
    message: commit.message,
    author_name: commit.author_name,
    author_email: commit.author_email,
    committer_name: commit.committer_name,
    committer_email: commit.committer_email,
    authored_date: commit.authored_date,
    committed_date: commit.committed_date,
    web_url: commit.web_url,
  };
}

function normalizeMergeRequest(project: GitLabProject, mr: GitLabMergeRequest) {
  return {
    type: "merge_request" as const,
    project_id: project.id,
    project_name: project.name,
    project_path: project.path_with_namespace,
    id: mr.id,
    iid: mr.iid,
    title: mr.title,
    description: mr.description,
    state: mr.state,
    author_username: mr.author?.username,
    author_name: mr.author?.name,
    source_branch: mr.source_branch,
    target_branch: mr.target_branch,
    created_at: mr.created_at,
    updated_at: mr.updated_at,
    merged_at: mr.merged_at,
    web_url: mr.web_url,
  };
}

function normalizeIssue(project: GitLabProject, issue: GitLabIssue) {
  return {
    type: "issue" as const,
    project_id: project.id,
    project_name: project.name,
    project_path: project.path_with_namespace,
    id: issue.id,
    iid: issue.iid,
    title: issue.title,
    description: issue.description,
    state: issue.state,
    author_username: issue.author?.username,
    author_name: issue.author?.name,
    labels: issue.labels?.join(", ") || "",
    created_at: issue.created_at,
    updated_at: issue.updated_at,
    closed_at: issue.closed_at,
    web_url: issue.web_url,
  };
}

function normalizeEvent(event: GitLabEvent) {
  return {
    type: "event" as const,
    id: event.id,
    action_name: event.action_name,
    target_type: event.target_type,
    target_title: event.target_title,
    created_at: event.created_at,
    push_commit_count: event.push_data?.commit_count,
    push_action: event.push_data?.action,
    push_ref_type: event.push_data?.ref_type,
    push_commit_title: event.push_data?.commit_title,
    note_body: event.note?.body?.slice(0, 500), // Truncate long notes
  };
}

function escapeCsv(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

async function writeCsv(path: string, rows: Record<string, unknown>[]): Promise<void> {
  if (!rows.length) die("No data found to write.", 2);
  const firstRow = rows[0];
  if (!firstRow) die("No data found to write.", 2);
  const headers = Object.keys(firstRow);
  const lines: string[] = [];
  lines.push(headers.join(","));
  for (const r of rows) {
    lines.push(headers.map((h) => escapeCsv(r[h])).join(","));
  }
  await Bun.write(path, lines.join("\n"));
}

async function writeJson(path: string, data: unknown): Promise<void> {
  await Bun.write(path, JSON.stringify(data, null, 2));
}

// Fetch commits for a project
async function fetchCommits(
  apiBase: string,
  token: string,
  project: GitLabProject,
  authorEmail: string,
  since: string | null,
  until: string | null
): Promise<ReturnType<typeof normalizeCommit>[]> {
  const params: Record<string, string | number> = {
    per_page: 100,
    author: authorEmail,
  };
  if (since) params.since = since;
  if (until) params.until = until;

  const commits = await getAllPages<GitLabCommit>(
    `${apiBase}/projects/${project.id}/repository/commits`,
    token,
    params
  );

  return commits.map((c) => normalizeCommit(project, c));
}

// Fetch merge requests authored by user for a project
async function fetchMergeRequests(
  apiBase: string,
  token: string,
  project: GitLabProject,
  username: string,
  since: string | null,
  until: string | null
): Promise<ReturnType<typeof normalizeMergeRequest>[]> {
  const params: Record<string, string | number> = {
    per_page: 100,
    author_username: username,
    state: "all",
  };
  if (since) params.created_after = since;
  if (until) params.created_before = until;

  const mrs = await getAllPages<GitLabMergeRequest>(
    `${apiBase}/projects/${project.id}/merge_requests`,
    token,
    params
  );

  return mrs.map((mr) => normalizeMergeRequest(project, mr));
}

// Fetch issues authored by user for a project
async function fetchIssues(
  apiBase: string,
  token: string,
  project: GitLabProject,
  username: string,
  since: string | null,
  until: string | null
): Promise<ReturnType<typeof normalizeIssue>[]> {
  const params: Record<string, string | number> = {
    per_page: 100,
    author_username: username,
    state: "all",
  };
  if (since) params.created_after = since;
  if (until) params.created_before = until;

  const issues = await getAllPages<GitLabIssue>(
    `${apiBase}/projects/${project.id}/issues`,
    token,
    params
  );

  return issues.map((issue) => normalizeIssue(project, issue));
}

// Fetch user events (global activity timeline)
async function fetchUserEvents(
  apiBase: string,
  token: string,
  since: string | null,
  until: string | null
): Promise<ReturnType<typeof normalizeEvent>[]> {
  const params: Record<string, string | number> = {
    per_page: 100,
  };
  if (since) params.after = since;
  if (until) params.before = until;

  const events = await getAllPages<GitLabEvent>(
    `${apiBase}/events`,
    token,
    params
  );

  return events.map((e) => normalizeEvent(e));
}

async function main() {
  const args = parseArgs(Bun.argv);

  const GITLAB_URL = requiredEnv("GITLAB_URL").replace(/\/$/, "");
  const TOKEN = requiredEnv("GITLAB_TOKEN");
  const AUTHOR_EMAIL = Bun.env.AUTHOR_EMAIL;
  const GITLAB_USERNAME = Bun.env.GITLAB_USERNAME;

  // Validate required env vars based on export types
  if (args.types.includes("commits") && !AUTHOR_EMAIL) {
    die("Please set AUTHOR_EMAIL env var for commit filtering.");
  }
  if ((args.types.includes("merge_requests") || args.types.includes("issues")) && !GITLAB_USERNAME) {
    die("Please set GITLAB_USERNAME env var for merge request/issue filtering.");
  }

  const apiBase = `${GITLAB_URL}/api/v4`;

  // Structure to hold all exported data
  const exportData: {
    commits: ReturnType<typeof normalizeCommit>[];
    merge_requests: ReturnType<typeof normalizeMergeRequest>[];
    issues: ReturnType<typeof normalizeIssue>[];
    events: ReturnType<typeof normalizeEvent>[];
    metadata: {
      exported_at: string;
      gitlab_url: string;
      types: ExportType[];
      since: string | null;
      until: string | null;
    };
  } = {
    commits: [],
    merge_requests: [],
    issues: [],
    events: [],
    metadata: {
      exported_at: new Date().toISOString(),
      gitlab_url: GITLAB_URL,
      types: args.types,
      since: args.since,
      until: args.until,
    },
  };

  // Fetch user events first (global, not per-project)
  if (args.types.includes("events")) {
    console.error("Fetching your activity events…");
    const events = await fetchUserEvents(apiBase, TOKEN, args.since, args.until);
    exportData.events = events;
    console.error(`Found ${events.length} events.`);
  }

  // Fetch project-specific data
  const projectTypes = args.types.filter((t): t is Exclude<ExportType, "events"> => t !== "events");

  if (projectTypes.length > 0) {
    console.error("Fetching your projects…");
    const projects = await getAllPages<GitLabProject>(
      `${apiBase}/projects`,
      TOKEN,
      {
        membership: "true",
        per_page: 100,
        simple: "true",
        order_by: "last_activity_at",
        sort: "desc",
        archived: args.includeArchived ? "true" : "false",
      }
    );
    console.error(`Found ${projects.length} projects.`);

    let idx = 0;
    for (const project of projects) {
      idx += 1;
      const typesStr = projectTypes.join(", ");
      console.error(`[${idx}/${projects.length}] Fetching ${typesStr} for ${project.path_with_namespace}…`);

      if (args.types.includes("commits") && AUTHOR_EMAIL) {
        const commits = await fetchCommits(apiBase, TOKEN, project, AUTHOR_EMAIL, args.since, args.until);
        exportData.commits.push(...commits);
      }

      if (args.types.includes("merge_requests") && GITLAB_USERNAME) {
        const mrs = await fetchMergeRequests(apiBase, TOKEN, project, GITLAB_USERNAME, args.since, args.until);
        exportData.merge_requests.push(...mrs);
      }

      if (args.types.includes("issues") && GITLAB_USERNAME) {
        const issues = await fetchIssues(apiBase, TOKEN, project, GITLAB_USERNAME, args.since, args.until);
        exportData.issues.push(...issues);
      }

      if (args.sleepMs > 0) await sleep(args.sleepMs);
    }
  }

  // Write output
  const outLower = args.out.toLowerCase();
  if (outLower.endsWith(".json")) {
    await writeJson(args.out, exportData);
  } else if (outLower.endsWith(".csv")) {
    // For CSV, flatten all data into a single array
    const allRows: Record<string, unknown>[] = [
      ...exportData.commits,
      ...exportData.merge_requests,
      ...exportData.issues,
      ...exportData.events,
    ];
    if (allRows.length === 0) {
      die("No data found to export.", 2);
    }
    await writeCsv(args.out, allRows);
  } else {
    die("Output file must end with .csv or .json");
  }

  // Summary
  const counts = [
    exportData.commits.length > 0 ? `${exportData.commits.length} commits` : null,
    exportData.merge_requests.length > 0 ? `${exportData.merge_requests.length} merge requests` : null,
    exportData.issues.length > 0 ? `${exportData.issues.length} issues` : null,
    exportData.events.length > 0 ? `${exportData.events.length} events` : null,
  ]
    .filter(Boolean)
    .join(", ");

  console.error(`Done. Exported ${counts || "no data"} to ${args.out}`);
}

main().catch((e) => die(e?.stack || String(e)));