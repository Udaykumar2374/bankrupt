// Paid call sites (S3, S4): which calls cost money, their settings, model and output cap.
import { skipOuter, ts } from "./parser.mjs";
import { matchAny, matchChain, matchPrefix, propTail, returnsOf } from "./values.mjs";

export function createPaid(cx, values) {
  const { rules } = cx;

  // How a call was recognised:
  //   source     the value was traced through the code to an import (works without packages)
  //   type       the type checker named the SDK class (needs the package installed)
  //   name-only  the package is missing and only the end of the call matched a rule
  function identify(call) {
    if (!ts.isCallExpression(call)) return null;
    const chain = values.origin(call.expression);
    for (const rule of rules.paidCalls) if (matchAny(chain, rule.patterns)) return { rule, via: "source", chain };
    if (matchAny(chain, rules.fetchPatterns)) {
      const host = hostOf(urlPrefix(call.arguments[0]));
      const hit = host && rules.fetchCalls.find((f) => f.hosts.includes(host));
      return hit ? { rule: hit.rule, via: "source", chain } : null;
    }

    // Walk receivers from the outermost in: client.withOptions().responses.create -> client...
    const props = [];
    for (let e = skipOuter(call.expression, { await: false }); ts.isPropertyAccessExpression(e); e = skipOuter(e.expression, { await: false })) {
      props.unshift({ kind: "prop", name: e.name.text });
      const root = values.typeRoot(e.expression);
      if (!root) continue;
      const typed = { root: root.root, steps: [...root.steps, ...props] };
      for (const rule of rules.paidCalls) if (rule.patterns.some((p) => matchChain(typed, p))) return { rule, via: "type", chain: typed };
    }

    if (chain?.root?.kind === "import" && chain.root.missing) {
      const tail = propTail(chain.steps).map((s) => s.name);
      for (const rule of rules.paidCalls) {
        for (const p of rule.patterns) {
          if (p.module !== chain.root.module || p.steps.length >= chain.steps.length) continue;
          const ptail = propTail(p.steps);
          if (!ptail.length || ptail.length > tail.length) continue;
          const tailOk = ptail.every((s, i) => s.names.has(tail[tail.length - ptail.length + i]));
          if (tailOk) return { rule, via: "name-only", chain };
        }
      }
    }
    return null;
  }

  // The start of a URL argument: a constant, or the constant head of a template.
  function urlPrefix(expr) {
    if (!expr) return null;
    const v = values.constValue(expr);
    if (typeof v === "string") return v;
    const e = skipOuter(expr, { await: false });
    if (!ts.isTemplateExpression(e)) return null;
    let s = e.head.text;
    for (const span of e.templateSpans) {
      const x = values.constValue(span.expression);
      if (x === undefined) return s;
      s += String(x) + span.literal.text;
    }
    return s;
  }

  const hostOf = (url) => {
    if (typeof url !== "string" || !url.includes("://")) return null;
    try {
      return new URL(url).hostname;
    } catch {
      return null;
    }
  };

  // Constructor for agent-style calls: new ToolLoopAgent({...}).generate()
  const constructorOf = (chain) => [...(chain?.steps ?? [])].reverse().find((s) => s.kind === "new" && s.node)?.node ?? null;

  function settingsOf(call, rule, ctor) {
    const objs = [];
    if (rule.settings_from.includes("call")) {
      const arg = call.arguments[rule.config_arg];
      objs.push(arg ? values.resolveObject(arg) : { props: new Map(), unknown: false, node: null });
    }
    if (rule.settings_from.includes("chain")) {
      // getGenerativeModel({...}).startChat({...}).sendMessage(): the nearest settings win.
      const made = [...(values.origin(call.expression)?.steps ?? [])]
        .map((s, i, all) => (s.kind === "call" && s.node && all[i - 1]?.kind === "prop" && rule.chain_settings.includes(all[i - 1].name) ? s.node : null))
        .filter(Boolean)
        .reverse();
      if (!made.length) objs.push(null); // matched another way: settings not seen
      for (const m of made) objs.push(m.arguments[0] ? values.resolveObject(m.arguments[0]) : { props: new Map(), unknown: false, node: null });
    }
    if (rule.settings_from.includes("constructor")) {
      const carg = ctor?.arguments?.[0];
      objs.push(ctor ? (carg ? values.resolveObject(carg) : { props: new Map(), unknown: false, node: null }) : null);
    }
    return objs;
  }

  function lookupModel(id, provider) {
    if (typeof id !== "string") return null;
    let name = id;
    let prov = provider;
    if (rules.gatewayModelStrings && id.includes("/")) [prov, name] = [id.slice(0, id.indexOf("/")), id.slice(id.indexOf("/") + 1)];
    const hit =
      rules.models.find((m) => (m.id === name || m.aliases?.includes(name)) && (!prov || m.provider === prov)) ??
      rules.models.find((m) => m.id === name || m.aliases?.includes(name));
    if (hit) return { id: hit.id, provider: hit.provider, max_output_tokens: hit.max_output_tokens, max_output_tokens_long_decode: hit.max_output_tokens_long_decode ?? null };
    return { id: name, provider: prov ?? null, max_output_tokens: null, max_output_tokens_long_decode: null };
  }

  // Model named by the settings: a string, a constant, or an AI SDK provider call.
  function modelOf(paid) {
    if (!paid.rule.model) return null;
    const s = values.getSetting(paid.settings, paid.rule.model);
    if (s.status !== "found") return null;
    const v = values.constValue(s.value);
    if (typeof v === "string") return lookupModel(v, paid.rule.provider);
    const def = values.definingExpr(s.value);
    if (def && ts.isCallExpression(def)) {
      const chain = values.origin(def.expression);
      const factory = rules.modelFactories.find((f) => matchAny(chain, f.patterns));
      const id = factory && def.arguments[0] ? values.constValue(def.arguments[0]) : undefined;
      if (typeof id === "string") return lookupModel(id, factory.provider);
    }
    return null;
  }

  // ---------- where the client sends requests ----------

  // The base URL setting: on the SDK client's constructor, or on an AI SDK provider
  // factory (createOpenAI({ baseURL })). null when the provider's own endpoint is used.
  // The call that builds the client: the SDK client's constructor (new OpenAI({...})), or the AI SDK
  // provider factory the model comes from (createOpenAI({...})). field: "base_url" or "api_key".
  // -> { make, keys } or null when no such call is seen (the SDK's defaults apply).
  function clientMake(paid, field) {
    if (paid.rule.fetch) return null;
    const own = field === "api_key" ? paid.rule.api_key.length || paid.rule.api_key_arg !== null : paid.rule.base_url.length;
    if (own || paid.rule.provider) {
      const make = paid.ctor && ts.isNewExpression(paid.ctor) ? paid.ctor : null;
      return make ? { make, keys: paid.rule[field], env: paid.rule.api_key_env } : null;
    }
    const m = values.getSetting(paid.settings, paid.rule.model);
    const def = m.status === "found" ? values.definingExpr(m.value) : null;
    if (!def || !ts.isCallExpression(def)) return null;
    const chain = values.origin(def.expression);
    const factory = rules.modelFactories.find((f) => matchAny(chain, f.patterns));
    const make = chain?.steps.find((st) => st.kind === "call" && st.node)?.node ?? null;
    return make && factory ? { make, keys: factory[field] ?? [], env: factory.api_key_env ?? [] } : null;
  }

  function baseUrlSetting(paid) {
    const c = clientMake(paid, "base_url");
    const make = c?.make;
    const keys = c?.keys ?? [];
    if (!make || !keys.length) return null;
    const arg = make.arguments?.[0];
    const cfg = arg ? values.resolveObject(arg) : { props: new Map(), unknown: false };
    for (const k of keys) {
      const st = values.getSetting([cfg], k);
      if (st.status === "found") return { value: st.value, client: cx.loc(make) };
    }
    return null; // not set, or set somewhere the scanner cannot see: the provider's own endpoint is assumed
  }

  // The API key the client is built with: { value: expression or null (not given), at: the client } |
  // { unknown: true } (settings built where the scanner cannot see) | null (no client seen). With no key
  // given, the SDKs read the owner's environment variable.
  function apiKeySetting(paid) {
    const c = clientMake(paid, "api_key");
    if (!c) return null;
    const at = cx.loc(c.make);
    const env = c.env;
    if (paid.rule.api_key_arg !== null && ts.isNewExpression(c.make) && c.make === paid.ctor) {
      return { value: c.make.arguments?.[paid.rule.api_key_arg] ?? null, at, env };
    }
    const arg = c.make.arguments?.[0];
    if (!arg) return { value: null, at, env };
    const cfg = values.resolveObject(arg);
    for (const k of c.keys) {
      const st = values.getSetting([cfg], k);
      if (st.status === "found") return { value: st.value, at, env };
      if (st.status === "unknown") return { unknown: true, at, env };
    }
    return { value: null, at, env };
  }

  // -> null | { kind: "local" | "custom", url, env, billed: true | false | "unknown", client: where it is built }
  function endpointOf(paid) {
    const set = baseUrlSetting(paid);
    if (!set) return null;
    const v = values.constValue(set.value);
    if (typeof v === "string") {
      let host = "";
      try {
        host = new URL(v.includes("://") ? v : `http://${v}`).hostname.replace(/^\[|\]$/g, "");
      } catch {}
      return { kind: rules.localHosts.has(host) ? "local" : "custom", url: v, env: [], billed: !rules.localHosts.has(host), client: set.client };
    }
    const env = envNames(set.value);
    const said = [...env, set.client.file].map((k) => cx.config.endpoints[k]).filter(Boolean);
    const billed = said.includes("billed") ? true : said.includes("local") ? false : "unknown";
    return { kind: billed === false ? "local" : "custom", url: null, env, billed, client: set.client };
  }

  // Environment variables a value is read from: process.env.X, directly or through
  // variables, fields and local helpers (parseBasePath(process.env.X)).
  function envNames(expr) {
    const out = new Set();
    const seen = new Set();
    const go = (n, depth) => {
      if (!n || depth > 4 || seen.has(n)) return;
      seen.add(n);
      if (ts.isIdentifier(n) || ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
        const ch = values.origin(n);
        const p = ch && matchPrefix(ch, rules.envReads);
        if (p && ch.steps[p.steps.length]?.kind === "prop") {
          out.add(ch.steps[p.steps.length].name);
          return;
        }
        if (ts.isPropertyAccessExpression(n)) {
          for (const x of values.memberExprs(values.symbolOf(n.name))) go(x, depth + 1);
          return go(n.expression, depth);
        }
      }
      if (ts.isCallExpression(n)) {
        const f = values.resolveFunction(n.expression);
        if (f?.body) for (const r of ts.isBlock(f.body) ? returnsOf(f).map((x) => x.expression) : [f.body]) go(r, depth + 1);
      }
      ts.forEachChild(n, (c) => go(c, depth));
    };
    go(expr, 0);
    return [...out].sort();
  }

  // Find every paid call in the project, once.
  function collect(sourceFiles) {
    const out = [];
    for (const sf of sourceFiles) {
      const visit = (n) => {
        if (ts.isCallExpression(n)) {
          const hit = identify(n);
          if (hit) {
            const ctor = constructorOf(hit.chain);
            const paid = { node: n, rule: hit.rule, via: hit.via, ctor, chain: hit.chain };
            paid.settings = settingsOf(n, hit.rule, ctor);
            paid.model = modelOf(paid);
            paid.endpoint = endpointOf(paid);
            out.push(paid);
          } else noteUnresolved(n);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    return out;
  }

  // A call that ends like a paid call (x.chat.completions.create) on a value the scanner
  // could not trace. Listed as skipped, never as a finding.
  const tails = rules.paidCalls.flatMap((r) => r.patterns.map((p) => propTail(p.steps))).filter((t) => t.length >= 2);
  function noteUnresolved(call) {
    const names = [];
    let e = skipOuter(call.expression, { await: false });
    while (ts.isPropertyAccessExpression(e)) {
      names.unshift(e.name.text);
      e = skipOuter(e.expression, { await: false });
    }
    if (names.length < 2) return;
    const chain = values.origin(call.expression);
    if (chain?.root?.kind === "import" || chain?.root?.kind === "local") return;
    const hit = tails.find((t) => t.length <= names.length && t.every((s, i) => s.names.has(names[names.length - t.length + i])));
    if (hit) {
      cx.skip({
        kind: "possible-paid-call",
        ...cx.loc(call),
        detail: `.${names.join(".")}() looks like a paid call, but the scanner could not trace what it is called on.`,
      });
    }
  }

  // The provider a call bills, when the model itself is not readable: the service's own
  // provider, or the AI SDK factory the model is built with (openai(body.model)).
  function providerOf(paid) {
    if (paid.rule.provider) return paid.rule.provider;
    if (!paid.rule.model) return null;
    const s = values.getSetting(paid.settings, paid.rule.model);
    const def = s.status === "found" ? values.definingExpr(s.value) : null;
    if (def && ts.isCallExpression(def)) return rules.modelFactories.find((f) => matchAny(values.origin(def.expression), f.patterns))?.provider ?? null;
    // "openai/" + id or `openai/${id}`: a gateway id whose provider is fixed in the code.
    const e = s.status === "found" ? skipOuter(s.value, { await: false }) : null;
    const head = !e ? null : ts.isTemplateExpression(e) ? e.head.text : ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken && ts.isStringLiteralLike(e.left) ? e.left.text : null;
    const p = head?.match(/^([a-z0-9-]+)\/$/)?.[1];
    return p && rules.gatewayProviders.has(p) ? p : null;
  }

  return { collect, lookupModel, providerOf, apiKeySetting, envNames };
}
