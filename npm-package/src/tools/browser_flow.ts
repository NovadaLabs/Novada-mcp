import axios, { AxiosError } from "axios";
import { z } from "zod";
import {
  classifyBusinessCode,
  classifyError,
  makeNovadaError,
  NovadaError,
  NovadaErrorCode,
  redactSecrets,
  sanitizeServerMsg,
  toolFailure,
} from "../_core/errors.js";
import { isBlockedHost } from "../utils/ssrf.js";
import { refuseUnderFetchPolicy } from "../utils/fetch-policy.js";

// ─── Schema & Types ──────────────────────────────────────────────────────────

const BrowserFlowActionSchema = z.object({
  type: z
    .enum(["click", "scroll", "wait", "type", "screenshot"])
    .describe("Action type to perform on the page."),
  selector: z
    .string()
    .optional()
    .describe("CSS selector for click/type actions. Not required for scroll/wait/screenshot."),
  value: z
    .string()
    .optional()
    .describe("Text to type (for 'type' action) or scroll direction (for 'scroll': 'up'|'down')."),
  delay: z
    .number()
    .int()
    .min(0)
    .max(30000)
    .optional()
    .describe("Delay in milliseconds before executing this action. Max 30000ms."),
});

export type BrowserFlowAction = z.infer<typeof BrowserFlowActionSchema>;

export const BrowserFlowParamsSchema = z.object({
  url: z
    .string()
    .url("A valid URL is required")
    .refine((url) => /^https?:\/\//i.test(url), "Only HTTP and HTTPS URLs are supported")
    .refine((url) => {
      // Delegate to the shared isBlockedHost guard (single source of truth) rather than a
      // hand-rolled regex — the previous inline regex missed 0.0.0.0/8, CGNAT 100.64/10, and
      // ULA fc00::/7, which isBlockedHost covers. Do not reintroduce a per-tool host regex.
      try {
        return !isBlockedHost(new URL(url).hostname);
      } catch { return false; }
    }, "URLs pointing to localhost or private network ranges are not allowed")
    .describe("The URL to open in the cloud browser. Must be a publicly accessible HTTP/HTTPS URL."),
  actions: z
    .array(BrowserFlowActionSchema)
    .min(1, "At least one action is required")
    .max(20, "Maximum 20 actions per call")
    .describe(
      "Ordered sequence of browser actions to execute. Each action has a type and optional selector/value/delay."
    ),
  country: z
    .string()
    .regex(/^[a-zA-Z]{0,2}$/, "country must be a 2-letter ISO country code or empty")
    .default("")
    .describe(
      "Optional 2-letter ISO 3166-1 country code for geo-targeting the browser session (e.g. 'us', 'gb', 'de')."
    ),
  session_id: z
    .string()
    .regex(/^[a-zA-Z0-9_\-\.]{0,64}$/, "session_id must be alphanumeric with underscores/hyphens only, max 64 chars")
    .optional()
    .describe(
      "Optional session ID for sticky sessions. When provided, the same browser session is reused across calls — preserving cookies, login state, and localStorage. Sessions expire after 10 minutes of inactivity."
    ),
});

export type BrowserFlowParams = z.infer<typeof BrowserFlowParamsSchema>;

export function validateBrowserFlowParams(
  args: Record<string, unknown> | undefined
): BrowserFlowParams {
  return BrowserFlowParamsSchema.parse(args ?? {});
}

// ─── API Configuration ───────────────────────────────────────────────────────

const BROWSER_FLOW_ENDPOINT = "https://api-m.novada.com/v1/browser_flow/browser_flow_use";

// ─── Response Types ──────────────────────────────────────────────────────────

interface ActionResult {
  action_type: string;
  status: "ok" | "error";
  content?: string;
  screenshot?: string;
  error?: string;
}

interface BrowserFlowApiResponse {
  code: number;
  msg?: string;
  data?: {
    session_id?: string;
    results?: ActionResult[];
    actions?: ActionResult[];
  } | null;
}

// ─── Tool Implementation ─────────────────────────────────────────────────────

/**
 * Execute a multi-step browser automation sequence via Novada's cloud browser.
 * Calls POST https://api-m.novada.com/v1/browser_flow/browser_flow_use with the
 * action sequence and returns per-action results as markdown.
 *
 * Supports sticky sessions via session_id for multi-call login flows.
 * On failure: returns agent_instruction with novada_browser as fallback.
 */
export async function novadaBrowserFlow(
  params: BrowserFlowParams,
  apiKey: string
): Promise<string> {
  // Fetch policy: no browser session under a direct-fetch policy (utils/fetch-policy.ts).
  refuseUnderFetchPolicy("browser");
  const { url, actions, country, session_id } = params;

  let apiResponse: BrowserFlowApiResponse | undefined;

  try {
    const payload: Record<string, unknown> = {
      url,
      actions: actions.map((a) => ({
        type: a.type,
        ...(a.selector !== undefined && { selector: a.selector }),
        ...(a.value !== undefined && { value: a.value }),
        ...(a.delay !== undefined && { delay: a.delay }),
      })),
    };

    if (country) {
      payload.country = country;
    }
    if (session_id) {
      payload.session_id = session_id;
    }

    const resp = await axios.post(BROWSER_FLOW_ENDPOINT, payload, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      timeout: 120000, // 2 min — browser flows can be slow
    });

    apiResponse = resp.data as BrowserFlowApiResponse;
  } catch (err: unknown) {
    if (err instanceof AxiosError) {
      const status = err.response?.status;

      if (status === 404) {
        return formatEndpointUnavailable(url, actions);
      }

      if (status === 401 || status === 403) {
        throw makeNovadaError(
          NovadaErrorCode.INVALID_API_KEY,
          "Invalid NOVADA_API_KEY or insufficient permissions for Browser Flow API."
        );
      }

      if (status === 429) {
        throw makeNovadaError(
          NovadaErrorCode.RATE_LIMITED,
          "Browser Flow API rate limit exceeded."
        );
      }

      const serverMsg = (err.response?.data as BrowserFlowApiResponse)?.msg ?? err.message;

      if (status && status >= 500) {
        throw makeNovadaError(
          NovadaErrorCode.API_DOWN,
          `Browser Flow API error (HTTP ${status}): ${serverMsg}`
        );
      }

      throw makeNovadaError(
        NovadaErrorCode.URL_UNREACHABLE,
        `Browser Flow API unreachable (HTTP ${status ?? "network error"}): ${serverMsg}`
      );
    }

    // Non-Axios errors — classify generically
    throw classifyError(err);
  }

  // ─── Response Parsing ────────────────────────────────────────────────────

  if (!apiResponse) {
    throw makeNovadaError(NovadaErrorCode.UNKNOWN, "Browser Flow API returned an empty response.");
  }

  if (apiResponse.code !== 0) {
    const errorMessages: Record<number, string> = {
      10000: "Authentication failure — NOVADA_API_KEY is invalid or missing. Verify the key at https://dashboard.novada.com/overview/.",
      11000: "Invalid API key.",
      11006:
        "Browser Flow API not activated on this account. Activate at https://dashboard.novada.com/overview/browser/ before retrying.",
      // API returns HTTP 200 but JSON code 401 for auth failures
      401: "Browser Flow API authentication failure — the API key may lack Browser Flow permissions. Use novada_browser (CDP) as an alternative, or activate Browser Flow at https://dashboard.novada.com/overview/browser/.",
    };

    if (apiResponse.code === 10000 || apiResponse.code === 401) {
      // Return formatted error (not throw) so the agent sees the fallback instructions
      return formatApiError(url, actions, errorMessages[apiResponse.code] ?? apiResponse.msg ?? "Authentication failure", session_id);
    }

    // A2 (2026-09-21): 10001's meaning is ENDPOINT-SPECIFIC and unverified for
    // browser_flow (search submit: invalid key; scrape submit: missing params;
    // scrape download: file-type limit). The old local guess — "Missing
    // required parameters. Check that url and actions are provided." — is
    // proven wrong (url and actions are schema-required, so they are ALWAYS
    // provided when this code arrives). Classify as a generic INVALID_PARAMS
    // whose instruction points at activation + params WITHOUT asserting what
    // is missing.
    if (apiResponse.code === 10001) {
      throw new NovadaError({
        code: NovadaErrorCode.INVALID_PARAMS,
        message: `Browser Flow API rejected the request (code 10001)${apiResponse.msg ? `: ${sanitizeServerMsg(apiResponse.msg)}` : ""}.`,
        agent_instruction:
          "Browser Flow returned code 10001 — its exact meaning is endpoint-specific and not documented. " +
          "Check that the Browser Flow product is activated (https://dashboard.novada.com/overview/browser/) " +
          "and that the call's parameters match the tool schema. " +
          // No "retry" wording here: retryable is false, and a literal agent
          // would obey contradictory prose (review cheap-win #4).
          "Fallback: novada_browser (CDP) supports the same actions with richer error detail.",
        retryable: false,
        businessCode: 10001,
      });
    }

    const msg =
      errorMessages[apiResponse.code] ??
      apiResponse.msg ??
      `API returned code ${apiResponse.code}`;

    // A2 (2026-09-21): route the remaining business codes through the ONE
    // shared BUSINESS_CODE_MAP (errors.ts) and THROW a typed NovadaError
    // instead of returning formatApiError's plain string — so 11004
    // ("Insufficient balance") carries the permanent/no-retry/top-up envelope,
    // and 11006/11000 carry their real taxonomy. formatApiError remains only
    // for the deliberate non-throw 10000/401 branch above.
    const mapped = classifyBusinessCode(apiResponse.code, apiResponse.msg);
    if (mapped !== NovadaErrorCode.UNKNOWN) {
      throw makeNovadaError(
        mapped,
        `Browser Flow API error (code ${apiResponse.code}): ${sanitizeServerMsg(msg)}`,
        `code ${apiResponse.code}`,
        apiResponse.code,
      );
    }

    // Unmapped code — still a typed error (never a plain string), carrying the
    // businessCode plus browser_flow-specific fallback guidance so the agent
    // keeps an actionable next step.
    throw new NovadaError({
      code: NovadaErrorCode.UNKNOWN,
      message: `Browser Flow API error (code ${apiResponse.code}): ${sanitizeServerMsg(msg)}`,
      agent_instruction:
        "The Browser Flow API returned an unrecognized error code. Verify the URL is publicly accessible " +
        "(not behind auth or on a private network) and that the Browser Flow product is activated " +
        "(https://dashboard.novada.com/overview/browser/). Fallback: use novada_browser with the same " +
        "actions — it uses CDP and has higher reliability.",
      retryable: false,
      businessCode: apiResponse.code,
    });
  }

  const resultData = apiResponse.data;
  const actionResults: ActionResult[] = resultData?.results ?? resultData?.actions ?? [];
  const returnedSessionId = resultData?.session_id ?? session_id;

  return formatSuccessResponse(url, actions, actionResults, returnedSessionId);
}

// ─── Formatters ──────────────────────────────────────────────────────────────

function formatSuccessResponse(
  url: string,
  actions: BrowserFlowAction[],
  results: ActionResult[],
  sessionId?: string
): string {
  const succeeded = results.filter((r) => r.status === "ok").length;
  const failed = results.length - succeeded;

  const lines: string[] = [
    `## Browser Flow Results`,
    `url: ${url}`,
    `actions: ${actions.length} | executed: ${results.length} | succeeded: ${succeeded} | failed: ${failed}${sessionId ? ` | session_id: ${sessionId}` : ""}`,
    ``,
    `---`,
    ``,
  ];

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const actionType = r.action_type ?? actions[i]?.type ?? `action_${i + 1}`;
    lines.push(`### Action ${i + 1}: ${actionType} [${r.status ?? "unknown"}]`);

    if (r.error) {
      lines.push(`Error: ${r.error}`);
    } else if (r.screenshot) {
      // Return screenshot as data URI for agent use
      const dataUri = r.screenshot.startsWith("data:")
        ? r.screenshot
        : `data:image/png;base64,${r.screenshot}`;
      lines.push(dataUri);
    } else if (r.content) {
      const content =
        r.content.length > 10000 ? r.content.slice(0, 10000) + "\n<!-- truncated -->" : r.content;
      lines.push(content);
    } else {
      lines.push(`(completed)`);
    }
    lines.push(``);
  }

  lines.push(`---`, `## Agent Hints`);
  if (sessionId) {
    lines.push(
      `- Session active: session_id="${sessionId}" — reuse this ID in subsequent novada_browser_flow calls to maintain state.`
    );
    lines.push(`- Sessions expire after 10 minutes of inactivity.`);
  } else {
    lines.push(`- Each call starts a fresh browser session — no cookies or state from prior calls.`);
    lines.push(
      `- Pass session_id to maintain login state and cookies across multiple novada_browser_flow calls.`
    );
  }
  lines.push(`- For CDP-based interactive automation with more action types, use novada_browser instead.`);
  if (failed > 0) {
    lines.push(
      `- ${failed} action(s) failed. If the issue persists, use novada_browser as a fallback — it supports more action types and richer error detail.`
    );
  }

  return lines.join("\n");
}

function formatApiError(
  url: string,
  actions: BrowserFlowAction[],
  message: string,
  sessionId?: string
): string {
  return toolFailure([
    `## Browser Flow — API Error`,
    `url: ${url}`,
    `actions_requested: ${actions.length}${sessionId ? ` | session_id: ${sessionId}` : ""}`,
    ``,
    `Error: ${redactSecrets(message)}`,
    ``,
    `---`,
    `## Agent Hints`,
    `agent_instruction: The Browser Flow API returned an error. Try the following:`,
    `  1. Verify the URL is publicly accessible (not behind auth or on a private network).`,
    `  2. Check that the Browser Flow product is activated: https://dashboard.novada.com/overview/browser/`,
    `  3. Fallback: Use novada_browser with the same actions — it uses CDP and has higher reliability.`,
    `  4. Fallback: Use novada_proxy_residential to route your own requests if you just need IP geo-targeting.`,
  ].join("\n"));
}

function formatEndpointUnavailable(url: string, actions: BrowserFlowAction[]): string {
  return toolFailure([
    `## Browser Flow — Endpoint Unavailable`,
    `url: ${url}`,
    `actions_requested: ${actions.length}`,
    ``,
    `The browser_flow endpoint returned 404. The API may not yet be deployed on this account.`,
    ``,
    `---`,
    `## Agent Hints`,
    `agent_instruction: novada_browser_flow endpoint is not available. Use one of these fallbacks:`,
    `  - novada_browser: CDP-based browser automation with navigate, click, type, screenshot, aria_snapshot — more action types, same cloud browser infrastructure.`,
    `  - novada_extract with render="render": Fetch a single URL without interaction (faster, lower cost).`,
    `  - novada_proxy_residential: Get a residential proxy to route your own HTTP client through.`,
  ].join("\n"));
}
