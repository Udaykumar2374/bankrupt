// Loads and validates rules/ (S3, S8). Patterns are compiled here; see rules/README.md.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_RULES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "rules");

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`rules: cannot read ${file}: ${e.message}`);
  }
};
const fail = (file, msg) => {
  throw new Error(`rules: ${file}: ${msg}`);
};
const alts = (s) => new Set(s.split("|"));

// "pkg#a|b new .x.y arg0 param1" -> { module, names, steps }
export function parsePattern(text, clients = {}, file = "?") {
  const tokens = text.trim().split(/\s+/);
  if (tokens[0].startsWith("$")) {
    const base = clients[tokens[0].slice(1)];
    if (!base) fail(file, `unknown client ${tokens[0]} in "${text}"`);
    return base.flatMap((b) => parsePattern(`${b} ${tokens.slice(1).join(" ")}`, {}, file));
  }
  const hash = tokens[0].lastIndexOf("#");
  if (hash <= 0) fail(file, `pattern must start with module#export or $client: "${text}"`);
  const steps = [];
  for (const t of tokens.slice(1)) {
    if (t === "new" || t === "call") steps.push({ kind: t });
    else if (t.startsWith(".")) for (const seg of t.slice(1).split(".")) steps.push({ kind: "prop", names: alts(seg) });
    else if (/^arg\d+$/.test(t)) steps.push({ kind: "arg", index: Number(t.slice(3)) });
    else if (/^param\d+$/.test(t)) steps.push({ kind: "param", index: Number(t.slice(5)) });
    else fail(file, `bad step "${t}" in "${text}"`);
  }
  return [{ module: tokens[0].slice(0, hash), names: alts(tokens[0].slice(hash + 1)), steps, text }];
}

const patterns = (list, clients, file) => (list ?? []).flatMap((p) => parsePattern(p, clients, file));

function loadService(file) {
  const s = readJson(file);
  for (const k of ["service", "name", "kind", "package", "calls"]) if (s[k] === undefined) fail(file, `missing "${k}"`);
  const clients = s.clients ?? {};
  // A service's API hosts: a fetch call whose URL is on one of them is a paid call with no settings to read.
  const fetchCall = s.hosts?.length ? [{ id: "fetch", callee: [], fetch: true, model: null, output_cap: null }] : [];
  return {
    ...s,
    hosts: s.hosts ?? [],
    calls: [...s.calls, ...fetchCall].map((c) => {
      if (!c.id || !Array.isArray(c.callee)) fail(file, `call needs id and callee`);
      if (c.settings_from?.includes("chain") && !c.chain_settings?.length) fail(file, `${c.id}: settings_from chain needs chain_settings`);
      if (c.output_cap !== null && !Array.isArray(c.output_cap)) fail(file, `${c.id}: output_cap must be a list or null`);
      return {
        ...c,
        service: s.service,
        provider: s.provider ?? null,
        patterns: patterns(c.callee, clients, file),
        config_arg: c.config_arg ?? 0,
        settings_from: c.settings_from ?? ["call"],
        chain_settings: c.chain_settings ?? [],
        fetch: c.fetch === true,
        cap_required: c.cap_required === true,
        base_url: s.base_url ?? [],
        // Where the client takes its API key: settings keys on the constructor, or its Nth argument.
        api_key: s.api_key ?? [],
        api_key_arg: s.api_key_arg ?? null,
        api_key_env: s.api_key_env ?? [], // the environment variables the SDK reads when no key is given
        loop: c.loop ?? null,
        // A plain fetch has no SDK retrying it.
        sdk_defaults: c.fetch === true ? { max_retries: 0, retries_setting: [], source: "fetch does not retry" } : { retries_setting: [], ...s.sdk_defaults },
      };
    }),
    step_limits: patterns(s.step_limits, clients, file),
    legacy_step_options: s.legacy_step_options ?? [],
    model_factories: (s.model_factories ?? []).map((m) => ({ provider: m.provider, base_url: m.base_url ?? [], api_key: m.api_key ?? [], api_key_env: m.api_key_env ?? [], patterns: patterns(m.callee, clients, file) })),
  };
}

function loadGuards(file) {
  const g = readJson(file);
  if (!Array.isArray(g.guards)) fail(file, `missing "guards"`);
  return {
    raw: g,
    guards: g.guards.map((x) => {
      if (!x.library) fail(file, `guard needs "library"`);
      if (!x.callee && !x.middleware && !x.value) fail(file, `${x.library}: needs callee, middleware or value`);
      if (x.callee && !["result", "throws"].includes(x.check)) fail(file, `${x.library}: check must be result or throws`);
      return {
        type: g.kind === "auth" ? "auth" : "rate",
        library: x.library,
        check: x.check ?? "middleware",
        await: x.await !== false,
        key: x.key ?? null,
        limit: x.limit ?? null,
        callback_reports: x.callback_reports === true,
        callee: patterns(x.callee, {}, file),
        middleware: patterns(x.middleware, {}, file),
        value: patterns(x.value, {}, file),
        requires_rule: patterns(x.requires_rule, {}, file),
      };
    }),
  };
}

const jsonFiles = (dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => join(dir, f));

export function loadRules(dir = DEFAULT_RULES_DIR) {
  const services = jsonFiles(join(dir, "services")).map(loadService);
  const auth = loadGuards(join(dir, "guards", "auth.json"));
  const rate = loadGuards(join(dir, "guards", "rate-limit.json"));
  const loops = readJson(join(dir, "guards", "loops.json"));
  const next = readJson(join(dir, "frameworks", "nextjs.json"));
  const express = readJson(join(dir, "frameworks", "express.json"));
  const models = readJson(join(dir, "models.json"));
  const leaks = readJson(join(dir, "leaks.json"));
  const languages = readJson(join(dir, "languages.json"));
  const endpoints = readJson(join(dir, "endpoints.json"));
  const review = readJson(join(dir, "guards", "review.json"));
  for (const id of ["BK001", "BK002", "BK003", "BK004", "BK005", "BK009"]) if (!leaks[id]?.severity) fail("leaks.json", `${id} needs a severity`);
  if (!Array.isArray(models.models) || typeof models.near_max_ratio !== "number") fail("models.json", "needs models and near_max_ratio");

  const keys = rate.raw.keys ?? {};
  const rules = {
    dir,
    services,
    paidCalls: services.flatMap((s) => s.calls).filter((c) => !c.fetch),
    fetchCalls: services.flatMap((s) => s.calls.filter((c) => c.fetch).map((c) => ({ rule: c, hosts: s.hosts }))),
    fetchPatterns: patterns(["global#fetch"], {}, "rules.mjs"),
    stepLimits: services.flatMap((s) => s.step_limits),
    legacyStepOptions: services.flatMap((s) => s.legacy_step_options),
    modelFactories: services.flatMap((s) => s.model_factories),
    gatewayModelStrings: services.some((s) => s.gateway_model_strings),
    auth: auth.guards,
    rateLimit: rate.guards,
    proxyRouteMatchers: patterns(auth.raw.proxy_route_matchers, {}, "auth.json"),
    proxyWrappers: patterns(auth.raw.proxy_wrappers, {}, "auth.json"),
    keys: {
      user: new Set((keys.user_props ?? []).map((s) => s.toLowerCase())),
      ip: new Set((keys.ip_props ?? []).map((s) => s.toLowerCase())),
      client: new Set((keys.client_props ?? []).map((s) => s.toLowerCase())),
      ipCalls: patterns(keys.ip_calls, {}, "rate-limit.json"),
    },
    customHints: (rate.raw.custom_hints ?? []).map((s) => s.toLowerCase()),
    review: {
      not_guard_modules: review.not_guard_modules ?? [],
      // Packages whose methods run a callback during the call (the paid-call SDKs, and those listed).
      callbacks_run_now: [...services.map((s) => s.package), ...(review.callbacks_run_now ?? [])],
      request_types: review.request_types ?? [],
      refuseStatus: new Set(review.refuse_status ?? []),
      refuseExits: patterns(review.refuse_exits, {}, "review.json"),
      refuseWords: new RegExp(review.refuse_words ?? "(?!)", "i"),
      operatorSecret: new RegExp(review.operator_secret_env ?? "(?!)", "i"),
      transparentWrappers: patterns(review.transparent_wrappers, {}, "review.json"),
    },
    actionClients: (next.action_clients ?? []).map((a) => ({ ...a, client: patterns(a.client, {}, "nextjs.json") })),
    timeSources: patterns(loops.time_sources, {}, "loops.json"),
    next: { ...next, exitPatterns: patterns(next.exits, {}, "nextjs.json") },
    express: {
      ...express,
      appPatterns: patterns(express.apps, {}, "express.json"),
      routerPatterns: patterns(express.routers, {}, "express.json"),
    },
    localHosts: new Set(endpoints.local_hosts ?? []),
    envReads: patterns(endpoints.env_reads, {}, "endpoints.json"),
    userKeyWords: new RegExp(endpoints.user_key_words ?? "(?!)", "i"),
    models: models.models,
    nearMaxRatio: models.near_max_ratio,
    gatewayProviders: new Set(models.gateway_providers ?? []),
    leaks,
    languages,
  };
  rules.allModules = () => {
    const out = new Set(services.map((s) => s.package));
    const add = (ps) => ps.forEach((p) => out.add(p.module));
    for (const c of rules.paidCalls) add(c.patterns);
    for (const g of [...rules.auth, ...rules.rateLimit]) [g.callee, g.middleware, g.value, g.requires_rule].forEach(add);
    [...rules.actionClients.map((a) => a.client), rules.review.refuseExits, rules.stepLimits, rules.proxyRouteMatchers, rules.proxyWrappers, rules.keys.ipCalls, rules.next.exitPatterns,
      rules.express.appPatterns, rules.express.routerPatterns, ...rules.modelFactories.map((m) => m.patterns)].forEach(add);
    for (const d of next.detect?.dependencies ?? []) out.add(d);
    out.delete("global");
    return [...out].sort();
  };
  return rules;
}
