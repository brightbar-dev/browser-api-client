/**
 * Send the request headers fetch() silently drops (Cookie, Origin, Referer, Host).
 *
 * A page cannot set them, but the extension can ask the browser to: one temporary
 * `declarativeNetRequest` SESSION rule, scoped to the single request's exact URL and method and to
 * requests from this extension's own tab, is added just before fetch() and removed as soon as the
 * response headers arrive (or the request fails or is cancelled). The permission is
 * `declarativeNetRequestWithHostAccess` only: it adds no install warning, works only for hosts the
 * extension already has access to, and reads no traffic. Pure logic lives here; the DNR object and
 * the tab id are injected so it runs under Node.
 *
 * Why not `tabIds: [-1]` (TAB_ID_NONE): that matches only requests with no tab, such as the service
 * worker's. The workspace is a full tab, so its requests carry that tab's id (measured in Chrome 156:
 * a `[-1]` rule never matched the app page's fetch; the tab's own id, and the extension as
 * `initiatorDomains`, both did).
 */

/** The headers the rule may set. Everything else fetch forbids (Content-Length, Connection, Sec-*, ...) stays unsent. */
const OVERRIDABLE = new Set(['cookie', 'host', 'origin', 'referer']);

export function isOverridableHeader(name: string): boolean {
  return OVERRIDABLE.has(name.trim().toLowerCase());
}

export interface HeaderSplit {
  /** Headers fetch() can carry itself. */
  fetchHeaders: Array<[string, string]>;
  /** One entry per overridable header, in first-seen order, names as the user typed them. */
  overrides: Array<{ header: string; value: string }>;
}

/**
 * Separate the headers the rule will set. A repeated Cookie is joined with `; ` (what a browser
 * does); for the others the last value wins. Header names are matched case-insensitively.
 */
export function splitOverrides(headers: Array<[string, string]>): HeaderSplit {
  const fetchHeaders: Array<[string, string]> = [];
  const overrides: HeaderSplit['overrides'] = [];
  for (const [name, value] of headers) {
    if (!isOverridableHeader(name)) {
      fetchHeaders.push([name, value]);
      continue;
    }
    const lower = name.trim().toLowerCase();
    const existing = overrides.find((o) => o.header.toLowerCase() === lower);
    if (!existing) overrides.push({ header: name.trim(), value });
    else existing.value = lower === 'cookie' ? `${existing.value}; ${value}` : value;
  }
  return { fetchHeaders, overrides };
}

export interface SessionRule {
  id: number;
  priority: number;
  action: {
    type: 'modifyHeaders';
    requestHeaders: Array<{ header: string; operation: 'set'; value: string }>;
  };
  condition: {
    urlFilter?: string;
    regexFilter?: string;
    isUrlFilterCaseSensitive?: boolean;
    requestMethods?: string[];
    resourceTypes: string[];
    tabIds?: number[];
    initiatorDomains?: string[];
  };
}

/** The slice of `declarativeNetRequest` this feature uses. */
export interface DnrApi {
  updateSessionRules(options: { addRules?: SessionRule[]; removeRuleIds?: number[] }): Promise<void>;
  getSessionRules(): Promise<SessionRule[]>;
}

export interface RuleScope {
  /** The app tab's id; a rule only ever matches requests made from this tab. */
  tabId?: number;
  /**
   * The host of this extension's own pages (the `initiatorDomains` entry), as a second fence: the extension id in
   * Chrome, an internal UUID in Firefox (where `runtime.id` is the add-on id, which is not a valid domain).
   */
  initiatorHost?: string;
}

/**
 * The URL as the browser puts it on the wire and matches rules against it: parsed and re-serialised (`https://a.b`
 * gains its `/`, a host is lower-cased and an IDN host becomes punycode, spaces and non-ASCII are percent-encoded),
 * without the fragment. A string that does not parse is used as it is.
 */
export function requestHref(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch {
    return url.split('#')[0]!;
  }
}

const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/g;

/**
 * The condition that matches exactly this URL and no other. A URL with no filter metacharacters
 * uses `urlFilter` with both anchors (`|…|`); `*`, `^` and `|` have meaning there, so a URL that
 * contains one is matched with an escaped, fully anchored `regexFilter` instead.
 */
export function exactUrlCondition(url: string): Pick<SessionRule['condition'], 'urlFilter' | 'regexFilter' | 'isUrlFilterCaseSensitive'> {
  const noFragment = requestHref(url);
  if (/[*^|]/.test(noFragment)) {
    return { regexFilter: `^${noFragment.replace(REGEX_SPECIALS, '\\$&')}$`, isUrlFilterCaseSensitive: true };
  }
  return { urlFilter: `|${noFragment}|`, isUrlFilterCaseSensitive: true };
}

export function buildOverrideRule(
  id: number,
  request: { url: string; method: string },
  overrides: HeaderSplit['overrides'],
  scope: RuleScope,
): SessionRule {
  const condition: SessionRule['condition'] = {
    ...exactUrlCondition(request.url),
    requestMethods: [request.method.toLowerCase()],
    resourceTypes: ['xmlhttprequest'],
  };
  if (scope.tabId !== undefined && scope.tabId >= 0) condition.tabIds = [scope.tabId];
  if (scope.initiatorHost) condition.initiatorDomains = [scope.initiatorHost];
  return {
    id,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: overrides.map(({ header, value }) => ({ header, operation: 'set' as const, value })),
    },
    condition,
  };
}

/** Random, so two app tabs never pick the same id. */
export function newRuleId(): number {
  return 1 + Math.floor(Math.random() * 0x7ffffffe);
}

// Sends that would match the same URL and method must not hold rules at the same time: both rules
// would match both requests, and only one header value could win. Each waits for the earlier one.
const turns = new Map<string, Promise<void>>();

async function takeTurn(key: string, signal?: AbortSignal): Promise<() => void> {
  const previous = turns.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  const chain = previous.then(() => mine);
  turns.set(key, chain);
  const done = () => {
    release();
    if (turns.get(key) === chain) turns.delete(key);
  };
  if (signal) {
    // A send that is cancelled (or times out) while it waits stops waiting. Later sends still queue behind
    // the earlier one, because `chain` only resolves after `previous` does.
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([previous, aborted]);
    } catch (e) {
      done();
      throw e;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    if (signal.aborted) {
      done();
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
  } else {
    await previous;
  }
  return done;
}

export class HeaderOverrideError extends Error {
  constructor(
    public headers: string[],
    reason: string,
  ) {
    super(reason);
  }
}

/**
 * Add the rule for this one request, run `send` (which must resolve once the browser has sent the
 * request and received its response headers), then remove the rule, whether `send` resolved,
 * threw or was cancelled. `signal` ends the wait for an earlier send to the same URL. If the browser refuses the rule, nothing is sent and a
 * `HeaderOverrideError` names the headers and the reason.
 */
export async function withHeaderOverrides<T>(
  dnr: DnrApi,
  request: { url: string; method: string },
  overrides: HeaderSplit['overrides'],
  scope: RuleScope,
  send: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (overrides.length === 0) return send();
  const done = await takeTurn(`${request.method.toUpperCase()} ${requestHref(request.url)}`, signal);
  const id = newRuleId();
  try {
    try {
      await dnr.updateSessionRules({ addRules: [buildOverrideRule(id, request, overrides, scope)] });
    } catch (e) {
      throw new HeaderOverrideError(
        overrides.map((o) => o.header),
        (e as Error).message || String(e),
      );
    }
    try {
      return await send();
    } finally {
      await dnr.updateSessionRules({ removeRuleIds: [id] }).catch(() => undefined);
    }
  } finally {
    done();
  }
}

/** Remove leftover rules from a page that was closed or reloaded mid-send: those scoped to this tab. */
export async function removeStaleRules(dnr: DnrApi, tabId: number | undefined): Promise<number> {
  if (tabId === undefined || tabId < 0) return 0;
  const stale = (await dnr.getSessionRules()).filter((r) => r.condition.tabIds?.includes(tabId)).map((r) => r.id);
  if (stale.length) await dnr.updateSessionRules({ removeRuleIds: stale });
  return stale.length;
}

/** Remove every session rule this extension holds. No other feature uses session rules; run at browser start. */
export async function removeAllRules(dnr: DnrApi): Promise<number> {
  const all = (await dnr.getSessionRules()).map((r) => r.id);
  if (all.length) await dnr.updateSessionRules({ removeRuleIds: all });
  return all.length;
}
