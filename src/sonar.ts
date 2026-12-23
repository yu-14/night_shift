const API = "https://sonarcloud.io/api";
const SAFE_SEVERITIES = new Set(["MINOR", "MAJOR"]);
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const MAX_ATTEMPTS = 5;

export interface Issue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface RawIssue {
  readonly key: string;
  readonly rule: string;
  readonly severity: string;
  readonly type: string;
  readonly component: string;
  readonly line?: number;
  readonly message: string;
  readonly flows?: readonly { readonly locations?: readonly { readonly component?: string }[] }[];
}

export type Gate = "OK" | "ERROR" | "PENDING";

export interface Sonar {
  issues(): Promise<Issue[]>;
  gate(prNumber: number): Promise<Gate>;
}

export interface SonarOptions {
  readonly token: string;
  readonly org: string;
  readonly projectKey: string;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

/** A safe issue is a minor or major code smell whose every location is in one file. */
export function toSafeIssue(raw: RawIssue): Issue | undefined {
  if (raw.type !== "CODE_SMELL" || !SAFE_SEVERITIES.has(raw.severity) || raw.line === undefined) return undefined;
  const locations = (raw.flows ?? []).flatMap((flow) => flow.locations ?? []);
  if (locations.some((location) => location.component !== undefined && location.component !== raw.component)) return undefined;
  const file = raw.component.slice(raw.component.indexOf(":") + 1);
  if (!raw.component.includes(":") || file.startsWith("/") || file.split("/").includes("..")) return undefined;
  return { key: raw.key, rule: raw.rule, severity: raw.severity, file, line: raw.line, message: raw.message };
}

export function backoffMs(attempt: number, retryAfter: string | null, random: () => number = Math.random): number {
  const asked = Number(retryAfter ?? "");
  if (retryAfter && Number.isFinite(asked)) return Math.min(asked * 1000, 120_000);
  const ceiling = Math.min(1000 * 2 ** attempt, 60_000);
  return ceiling / 2 + (random() * ceiling) / 2;
}

export function createSonar(options: SonarOptions): Sonar {
  const send = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

  async function get(url: URL): Promise<Response> {
    for (let attempt = 0; ; attempt += 1) {
      const response = await send(url, {
        headers: { Authorization: `Bearer ${options.token}` },
        signal: AbortSignal.timeout(30_000)
      });
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || attempt + 1 >= MAX_ATTEMPTS) return response;
      await sleep(backoffMs(attempt, response.headers.get("retry-after"), options.random));
    }
  }

  return {
    async issues() {
      const found: Issue[] = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const url = new URL(`${API}/issues/search`);
        url.search = new URLSearchParams({
          componentKeys: options.projectKey,
          organization: options.org,
          types: "CODE_SMELL",
          severities: "MINOR,MAJOR",
          resolved: "false",
          ps: String(PAGE_SIZE),
          p: String(page)
        }).toString();
        const response = await get(url);
        if (!response.ok) throw new Error(`SonarQube issue search failed with HTTP ${response.status}`);
        const body = (await response.json()) as { issues: RawIssue[] };
        found.push(...body.issues.flatMap((raw) => toSafeIssue(raw) ?? []));
        if (body.issues.length < PAGE_SIZE) break;
      }
      return found;
    },

    async gate(prNumber) {
      const url = new URL(`${API}/qualitygates/project_status`);
      url.search = new URLSearchParams({ projectKey: options.projectKey, pullRequest: String(prNumber) }).toString();
      const response = await get(url);
      // Until automatic analysis has seen the pull request, the API does not know it.
      if (response.status === 404) return "PENDING";
      if (!response.ok) throw new Error(`SonarQube quality gate check failed with HTTP ${response.status}`);
      const status = ((await response.json()) as { projectStatus?: { status?: string } }).projectStatus?.status;
      return status === "OK" || status === "ERROR" ? status : "PENDING";
    }
  };
}
