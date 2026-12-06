import { describe, it, expect } from 'vitest';
import {
  HeaderOverrideError, buildOverrideRule, exactUrlCondition, isOverridableHeader, removeAllRules, removeStaleRules, requestHref,
  splitOverrides, withHeaderOverrides, type DnrApi, type SessionRule,
} from '../utils/header-override';

/** An in-memory session ruleset that, like Chrome, refuses a duplicate id. */
function fakeDnr(opts: { failAdd?: Error } = {}) {
  const rules = new Map<number, SessionRule>();
  const calls: Array<{ addRules?: SessionRule[]; removeRuleIds?: number[] }> = [];
  const api: DnrApi = {
    async updateSessionRules(o) {
      calls.push(o);
      if (o.addRules && opts.failAdd) throw opts.failAdd;
      for (const id of o.removeRuleIds ?? []) rules.delete(id);
      for (const r of o.addRules ?? []) {
        if (rules.has(r.id)) throw new Error(`Rule with id ${r.id} does not have a unique ID`);
        rules.set(r.id, r);
      }
    },
    async getSessionRules() {
      return [...rules.values()];
    },
  };
  return { api, rules, calls };
}

const scope = { tabId: 41, initiatorHost: 'abcdefghijklmnopabcdefghijklmnop' };
const req = { url: 'https://api.example.com/items?a=1', method: 'POST' };

describe('isOverridableHeader', () => {
  it.each(['Cookie', 'cookie', 'Origin', 'REFERER', ' Host '])('%s can be set', (name) => expect(isOverridableHeader(name)).toBe(true));
  it.each(['Content-Length', 'Connection', 'Accept-Encoding', 'Sec-Fetch-Mode', 'Proxy-Authorization', 'Set-Cookie', 'Cookie2', 'Authorization', 'User-Agent'])(
    '%s stays out of the rule',
    (name) => expect(isOverridableHeader(name)).toBe(false),
  );
});

describe('splitOverrides', () => {
  it('moves only Cookie, Origin, Referer and Host out of the fetch headers, keeping order', () => {
    const { fetchHeaders, overrides } = splitOverrides([
      ['Accept', 'application/json'], ['Origin', 'https://app.example.com'], ['X-A', '1'], ['content-length', '9'], ['host', 'api.internal'],
    ]);
    expect(fetchHeaders).toEqual([['Accept', 'application/json'], ['X-A', '1'], ['content-length', '9']]);
    expect(overrides).toEqual([{ header: 'Origin', value: 'https://app.example.com' }, { header: 'host', value: 'api.internal' }]);
  });

  it('joins repeated Cookie headers with "; " and lets the last of any other repeat win', () => {
    const { overrides } = splitOverrides([['Cookie', 'a=1'], ['cookie', 'b=2'], ['Referer', 'https://x/1'], ['REFERER', 'https://x/2']]);
    expect(overrides).toEqual([{ header: 'Cookie', value: 'a=1; b=2' }, { header: 'Referer', value: 'https://x/2' }]);
  });

  it('returns nothing to override for ordinary headers', () => {
    expect(splitOverrides([['Accept', '*/*']]).overrides).toEqual([]);
  });
});

describe('exactUrlCondition', () => {
  it('anchors both ends of a plain URL and drops the fragment', () => {
    expect(exactUrlCondition('https://a.example/p?q=1#frag')).toEqual({ urlFilter: '|https://a.example/p?q=1|', isUrlFilterCaseSensitive: true });
  });

  it.each(['https://a.example/p?q=*', 'https://a.example/p?q=a^b', 'https://a.example/p?q=a|b'])(
    'uses an escaped, fully anchored regex when the URL holds a filter character: %s',
    (url) => {
      const c = exactUrlCondition(url);
      expect(c.urlFilter).toBeUndefined();
      const re = new RegExp(c.regexFilter!);
      expect(re.test(url)).toBe(true);
      expect(re.test(url + 'x')).toBe(false);
      expect(re.test('x' + url)).toBe(false);
      expect(re.test(url.replace('a.example', 'aXexample'))).toBe(false);
    },
  );
});

describe('requestHref — the URL as the browser matches it', () => {
  it.each([
    ['https://api.example.com', 'https://api.example.com/'],
    ['HTTPS://API.Example.COM/Path', 'https://api.example.com/Path'],
    ['https://a.example/p?q=a b&n=é#frag', 'https://a.example/p?q=a%20b&n=%C3%A9'],
    ['https://a.example/x/../y', 'https://a.example/y'],
    ['https://bücher.example/', 'https://xn--bcher-kva.example/'],
    ['http://127.0.0.1:8080/a#b', 'http://127.0.0.1:8080/a'],
  ])('%s → %s', (typed, wire) => expect(requestHref(typed)).toBe(wire));

  it('keeps a string that does not parse, minus the fragment', () => {
    expect(requestHref('not a url#x')).toBe('not a url');
  });

  it('makes the rule match the bare origin the browser requests as ".../"', () => {
    expect(exactUrlCondition('https://api.example.com').urlFilter).toBe('|https://api.example.com/|');
  });
});

describe('buildOverrideRule', () => {
  it('is a modifyHeaders rule scoped to one URL, one method, fetch/XHR and this tab and extension', () => {
    const rule = buildOverrideRule(7, req, [{ header: 'Cookie', value: 'sid=1' }, { header: 'Origin', value: 'https://app.example.com' }], scope);
    expect(rule).toEqual({
      id: 7,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Cookie', operation: 'set', value: 'sid=1' },
          { header: 'Origin', operation: 'set', value: 'https://app.example.com' },
        ],
      },
      condition: {
        urlFilter: '|https://api.example.com/items?a=1|',
        isUrlFilterCaseSensitive: true,
        requestMethods: ['post'],
        resourceTypes: ['xmlhttprequest'],
        tabIds: [41],
        initiatorDomains: ['abcdefghijklmnopabcdefghijklmnop'],
      },
    });
  });

  it('never uses TAB_ID_NONE: a rule without a real tab id is fenced by the extension alone', () => {
    const rule = buildOverrideRule(1, req, [{ header: 'Host', value: 'h' }], { tabId: -1, initiatorHost: 'ext' });
    expect(rule.condition.tabIds).toBeUndefined();
    expect(rule.condition.initiatorDomains).toEqual(['ext']);
  });

  it('only ever sets headers; it never removes, appends, blocks or redirects', () => {
    const rule = buildOverrideRule(1, req, [{ header: 'Cookie', value: 'a' }], scope);
    expect(rule.action.type).toBe('modifyHeaders');
    expect(rule.action.requestHeaders.every((h) => h.operation === 'set')).toBe(true);
  });
});

describe('withHeaderOverrides — the rule lives exactly as long as the send', () => {
  const overrides = [{ header: 'Cookie', value: 'sid=1' }];

  it('adds the rule before send runs and removes it once send resolves', async () => {
    const { api, rules } = fakeDnr();
    let during = 0;
    const result = await withHeaderOverrides(api, req, overrides, scope, async () => {
      during = rules.size;
      return 'response';
    });
    expect(result).toBe('response');
    expect(during).toBe(1);
    expect(rules.size).toBe(0);
  });

  it('removes the rule when the send fails', async () => {
    const { api, rules } = fakeDnr();
    await expect(withHeaderOverrides(api, req, overrides, scope, async () => { throw new TypeError('Failed to fetch'); })).rejects.toThrow('Failed to fetch');
    expect(rules.size).toBe(0);
  });

  it('removes the rule when the send is aborted', async () => {
    const { api, rules } = fakeDnr();
    const controller = new AbortController();
    const pending = withHeaderOverrides(api, req, overrides, scope, () => new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(rules.size).toBe(1);
    controller.abort();
    await expect(pending).rejects.toThrow('aborted');
    expect(rules.size).toBe(0);
  });

  it('does nothing at all when there is nothing to override', async () => {
    const { api, calls } = fakeDnr();
    expect(await withHeaderOverrides(api, req, [], scope, async () => 'ok')).toBe('ok');
    expect(calls).toEqual([]);
  });

  it('does not send, and names the headers and the reason, when the browser refuses the rule', async () => {
    const { api, rules } = fakeDnr({ failAdd: new Error('Rule with id 7 specifies an invalid header value') });
    let sent = false;
    const err = await withHeaderOverrides(api, req, [{ header: 'Cookie', value: 'a' }, { header: 'Origin', value: 'b' }], scope, async () => { sent = true; })
      .catch((e) => e);
    expect(sent).toBe(false);
    expect(err).toBeInstanceOf(HeaderOverrideError);
    expect(err.headers).toEqual(['Cookie', 'Origin']);
    expect(err.message).toContain('invalid header value');
    expect(rules.size).toBe(0);
  });

  it('makes two sends to the same URL and method take turns, so their rules never overlap', async () => {
    const { api, rules } = fakeDnr();
    const order: string[] = [];
    let peak = 0;
    const run = (name: string, ms: number) =>
      withHeaderOverrides(api, req, overrides, scope, async () => {
        order.push(`start ${name}`);
        peak = Math.max(peak, rules.size);
        await new Promise((r) => setTimeout(r, ms));
        order.push(`end ${name}`);
      });
    await Promise.all([run('a', 20), run('b', 1)]);
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b']);
    expect(peak).toBe(1);
    expect(rules.size).toBe(0);
  });

  it('stops waiting for its turn when cancelled, without sending or touching rules, and later sends still queue', async () => {
    const { api, rules } = fakeDnr();
    const events: string[] = [];
    let finishA!: () => void;
    const a = withHeaderOverrides(api, req, overrides, scope, () => new Promise<void>((r) => { events.push('start a'); finishA = r; }));
    await new Promise((r) => setTimeout(r, 5));
    const controller = new AbortController();
    const b = withHeaderOverrides(api, req, overrides, scope, async () => { events.push('start b'); }, controller.signal);
    const c = withHeaderOverrides(api, req, overrides, scope, async () => { events.push('start c'); });
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    await expect(b).rejects.toThrow();
    expect(events).toEqual(['start a']);
    expect(rules.size).toBe(1);
    finishA();
    await Promise.all([a, c]);
    expect(events).toEqual(['start a', 'start c']);
    expect(rules.size).toBe(0);
  });

  it('does not start at all when the signal is already aborted while it would have to wait', async () => {
    const { api, calls } = fakeDnr();
    let finishA!: () => void;
    const a = withHeaderOverrides(api, req, overrides, scope, () => new Promise<void>((r) => { finishA = r; }));
    await new Promise((r) => setTimeout(r, 5));
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    await expect(withHeaderOverrides(api, req, overrides, scope, async () => { ran = true; }, controller.signal)).rejects.toThrow();
    expect(ran).toBe(false);
    finishA();
    await a;
    expect(calls.filter((c) => c.addRules).length).toBe(1);
  });

  it('lets sends to different URLs run together', async () => {
    const { api, rules } = fakeDnr();
    let peak = 0;
    const run = (url: string) =>
      withHeaderOverrides(api, { url, method: 'GET' }, overrides, scope, async () => {
        peak = Math.max(peak, rules.size);
        await new Promise((r) => setTimeout(r, 10));
      });
    await Promise.all([run('https://a.example/1'), run('https://a.example/2')]);
    expect(peak).toBe(2);
    expect(rules.size).toBe(0);
  });
});

describe('stale rules', () => {
  async function seed(api: DnrApi) {
    await api.updateSessionRules({
      addRules: [
        buildOverrideRule(1, req, [{ header: 'Cookie', value: 'a' }], { tabId: 41, initiatorHost: 'e' }),
        buildOverrideRule(2, req, [{ header: 'Cookie', value: 'b' }], { tabId: 42, initiatorHost: 'e' }),
      ],
    });
  }

  it('removeStaleRules drops only the rules scoped to this tab', async () => {
    const { api, rules } = fakeDnr();
    await seed(api);
    expect(await removeStaleRules(api, 41)).toBe(1);
    expect([...rules.keys()]).toEqual([2]);
  });

  it('removeStaleRules does nothing without a real tab id', async () => {
    const { api, rules } = fakeDnr();
    await seed(api);
    expect(await removeStaleRules(api, undefined)).toBe(0);
    expect(await removeStaleRules(api, -1)).toBe(0);
    expect(rules.size).toBe(2);
  });

  it('removeAllRules empties the session ruleset and skips the call when it is already empty', async () => {
    const { api, rules, calls } = fakeDnr();
    await seed(api);
    expect(await removeAllRules(api)).toBe(2);
    expect(rules.size).toBe(0);
    const before = calls.length;
    expect(await removeAllRules(api)).toBe(0);
    expect(calls.length).toBe(before);
  });
});
