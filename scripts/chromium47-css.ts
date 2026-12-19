/*
 * Chromium 47 CSS parser emulation.
 *
 * The Tizen 3 browser silently discards CSS it cannot parse: unknown
 * properties, declarations with unsupported values, whole rules whose
 * selector list holds an unknown pseudo-class, and @supports/@media blocks
 * whose condition it cannot satisfy. This module removes the same things, so
 * any modern browser can render "what Chromium 47 kept" and a test can verify
 * that each discarded declaration has a surviving fallback.
 *
 * It models the parser only. Layout-engine behavior of features Chromium 47
 * does support (old flexbox sizing, for example) and JavaScript are outside
 * its reach; the Docker preview and the TV remain the check for those.
 */
import { createRequire } from "node:module";
import postcss, { type AtRule, type ChildNode, type Container, type Root, type Rule } from "postcss";
import selectorParser from "postcss-selector-parser";
import valueParser from "postcss-value-parser";

export const CHROMIUM_VERSION = 47;

interface SupportStatement {
  version_added: string | boolean | null;
  version_removed?: string | boolean | null;
  prefix?: string;
  alternative_name?: string;
  flags?: unknown[];
}
interface Feature {
  __compat?: { support: { chrome?: SupportStatement | SupportStatement[] } };
  [key: string]: unknown;
}
interface CssCompatData {
  "at-rules": Record<string, Feature>;
  properties: Record<string, Feature>;
  selectors: Record<string, Feature>;
  types: Record<string, Feature>;
}

const compatData = (createRequire(import.meta.url)("@mdn/browser-compat-data") as { css: CssCompatData }).css;

/*
 * Corrections to the support data, for behavior observed on the TV or in the
 * Chromium 47 preview. Keys are "property:<name>", "value:<property>:<keyword>",
 * "function:<name>", "selector:<name>", "at-rule:<name>" or "media:<feature>".
 */
const SUPPORT_OVERRIDES: Record<string, boolean> = {
  // The data dates these original flexbox keywords from the later box
  // alignment rewrite; flexbox has accepted them since it was unprefixed.
  "value:justify-content:space-between": true,
  "value:justify-content:space-around": true,
  "value:align-content:space-between": true,
  "value:align-content:space-around": true,
  "value:align-content:stretch": true,
  "value:align-items:stretch": true,
  // clip: rect() is CSS 2.1; the data entry is the newer rect() basic shape.
  "value:clip:rect": true,
};

// Properties whose value is a list of free-form names, where an unknown
// keyword is an ordinary name and never invalidates the declaration.
const FREE_FORM_VALUE_PROPERTIES = new Set(["font-family", "animation-name", "transition-property", "will-change", "content"]);

function statementsOf(feature: Feature | undefined): SupportStatement[] {
  const support = feature?.__compat?.support.chrome;
  if (!support) return [];
  return Array.isArray(support) ? support : [support];
}

function versionOf(value: string | boolean | null | undefined): number | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = Number.parseFloat(value.replace(/^≤/, ""));
  return Number.isNaN(parsed) ? undefined : parsed;
}

function statementActive(statement: SupportStatement): boolean {
  if (statement.flags) return false;
  if (statement.version_added === false) return false;
  const added = versionOf(statement.version_added);
  if (added !== undefined && added > CHROMIUM_VERSION) return false;
  if (statement.version_removed === true) return false;
  const removed = versionOf(statement.version_removed);
  return removed === undefined || removed > CHROMIUM_VERSION;
}

/** undefined means the data has no entry; callers then keep the CSS. */
function supported(feature: Feature | undefined, prefix = ""): boolean | undefined {
  if (!feature?.__compat) return undefined;
  return statementsOf(feature).some((statement) => !statement.alternative_name
    && (statement.prefix ?? "") === prefix && statementActive(statement));
}

function addedIn(feature: Feature | undefined): string {
  const statement = statementsOf(feature).find((candidate) => !candidate.prefix && !candidate.alternative_name && !candidate.flags);
  return typeof statement?.version_added === "string" ? `Chrome ${statement.version_added}` : "not in Chrome";
}

function child(feature: Feature | undefined, key: string): Feature | undefined {
  if (!feature || key === "__compat" || !Object.hasOwn(feature, key)) return undefined;
  const value = feature[key];
  return typeof value === "object" && value !== null ? value as Feature : undefined;
}

const alternativeNames = new Map<string, SupportStatement>();
for (const feature of Object.values(compatData.properties)) {
  for (const statement of statementsOf(feature)) {
    if (statement.alternative_name && !alternativeNames.has(statement.alternative_name)) {
      alternativeNames.set(statement.alternative_name, statement);
    }
  }
}

const VENDOR_PREFIX = /^-(webkit|moz|ms|o|khtml|apple)-(.+)$/;

function basePropertyName(property: string): string {
  if (Object.hasOwn(compatData.properties, property)) return property;
  return VENDOR_PREFIX.exec(property)?.[2] ?? property;
}

function propertyProblem(rawProperty: string): string | undefined {
  if (rawProperty.startsWith("--")) return "custom properties (Chrome 49)";
  const property = rawProperty.toLowerCase();
  const override = SUPPORT_OVERRIDES[`property:${property}`];
  if (override !== undefined) return override ? undefined : `property ${property} (override)`;
  const direct = child(compatData.properties as unknown as Feature, property);
  if (direct?.__compat) {
    return supported(direct) ? undefined : `property ${property} (${addedIn(direct)})`;
  }
  const vendor = VENDOR_PREFIX.exec(property);
  if (!vendor) return undefined;
  if (vendor[1] !== "webkit") return `vendor property ${property}`;
  const alternative = alternativeNames.get(property);
  if (alternative) return statementActive(alternative) ? undefined : `property ${property}`;
  const base = child(compatData.properties as unknown as Feature, vendor[2] ?? "");
  if (!base?.__compat) return undefined;
  if (supported(base, "-webkit-") || supported(base)) return undefined;
  return `property ${property} (unprefixed ${addedIn(base)})`;
}

// Value functions by name. A type that nests a same-named function
// (color → color()) resolves to the function, not to the data type.
const functionIndex = new Map<string, Feature>();
for (const [name, type] of Object.entries(compatData.types)) {
  functionIndex.set(name, child(type, name) ?? type);
}
for (const type of Object.values(compatData.types)) {
  for (const key of Object.keys(type)) {
    const nested = child(type, key);
    if (nested?.__compat && !functionIndex.has(key)) functionIndex.set(key, nested);
  }
}

function lengthUnitFeature(unit: string): Feature | undefined {
  const lengths = compatData.types.length;
  if (/^cq(w|h|i|b|min|max)$/.test(unit)) return child(lengths, "container_query_length_units");
  const viewport = /^([dsl])v(h|w|min|max|b|i)$/.exec(unit);
  if (viewport) {
    const size = { d: "dynamic", s: "small", l: "large" }[viewport[1] as "d" | "s" | "l"];
    return child(lengths, `viewport_percentage_units_${size}`);
  }
  return child(lengths, unit);
}

function valueProblem(rawProperty: string, value: string): string | undefined {
  const property = basePropertyName(rawProperty.toLowerCase());
  const propertyFeature = child(compatData.properties as unknown as Feature, property);
  let problem: string | undefined;
  valueParser(value).walk((node) => {
    if (problem) return false;
    if (node.type === "function") {
      const rawName = node.value.toLowerCase();
      if (rawName === "url" || rawName === "") return rawName === "" ? undefined : false;
      const vendor = VENDOR_PREFIX.exec(rawName);
      if (vendor && vendor[1] !== "webkit") { problem = `vendor function ${rawName}()`; return false; }
      const name = vendor?.[2] ?? rawName;
      const override = SUPPORT_OVERRIDES[`value:${property}:${name}`] ?? SUPPORT_OVERRIDES[`function:${name}`];
      const feature = child(propertyFeature, name) ?? child(propertyFeature, `${name}_function`) ?? functionIndex.get(name);
      const isSupported = override ?? (vendor ? (supported(feature, "-webkit-") ?? true) || supported(feature) : supported(feature));
      if (isSupported === false) { problem = `${name}() (${addedIn(feature)})`; return false; }
      if (/^(rgb|hsl)a?$/.test(name) && node.nodes.filter((part) => part.type === "word").length > 1
        && !node.nodes.some((part) => part.type === "div" && part.value === ",")) {
        problem = `space-separated ${name}() (Chrome 65)`;
        return false;
      }
      return undefined;
    }
    if (node.type !== "word") return undefined;
    const word = node.value.toLowerCase();
    if (/^#[0-9a-f]+$/.test(word)) {
      if (word.length === 5 || word.length === 9) problem = "hex colour with alpha (Chrome 62)";
      return undefined;
    }
    const dimension = valueParser.unit(word);
    if (dimension && dimension.unit) {
      const feature = lengthUnitFeature(dimension.unit.toLowerCase());
      if (supported(feature) === false) problem = `unit ${dimension.unit} (${addedIn(feature)})`;
      return undefined;
    }
    if (FREE_FORM_VALUE_PROPERTIES.has(property)) return undefined;
    const override = SUPPORT_OVERRIDES[`value:${property}:${word}`];
    const keyword = child(propertyFeature, word);
    if ((override ?? supported(keyword)) === false) problem = `${property}: ${word} (${addedIn(keyword)})`;
    return undefined;
  });
  return problem;
}

function declarationProblem(property: string, value: string): string | undefined {
  return propertyProblem(property) ?? valueProblem(property, value);
}

function selectorProblem(selector: string): string | undefined {
  let problem: string | undefined;
  try {
    selectorParser((root) => {
      root.walkNesting(() => { problem = "CSS nesting selector (Chrome 112)"; });
      root.walkPseudos((pseudo) => {
        if (problem) return;
        const name = pseudo.value.toLowerCase().replace(/^::?/, "");
        if (name.startsWith("-webkit-")) return;
        if (name.startsWith("-")) { problem = `vendor pseudo ${pseudo.value}`; return; }
        const feature = child(compatData.selectors as unknown as Feature, name);
        if ((SUPPORT_OVERRIDES[`selector:${name}`] ?? supported(feature)) === false) {
          problem = `${pseudo.value} (${addedIn(feature)})`;
          return;
        }
        if (name === "not") {
          const argument = pseudo.nodes.length === 1 ? pseudo.nodes[0] : undefined;
          const parts = argument?.nodes.filter((node) => node.type !== "comment") ?? [];
          if (parts.length !== 1 || parts[0]?.type === "combinator") problem = ":not() with a compound or list argument (Chrome 88)";
        }
      });
    }).processSync(selector);
  } catch {
    return "unparseable selector";
  }
  return problem;
}

/** Evaluates an @supports condition the way Chromium 47 would. */
export function evaluateSupportsCondition(condition: string): boolean {
  let position = 0;
  const skipSpace = () => { while (/\s/.test(condition[position] ?? "")) position += 1; };
  const keyword = (word: string) => {
    skipSpace();
    if (condition.slice(position, position + word.length).toLowerCase() !== word) return false;
    if (!/[\s(]/.test(condition[position + word.length] ?? " ")) return false;
    position += word.length;
    return true;
  };
  const balanced = () => {
    const start = position + 1;
    let depth = 0;
    for (; position < condition.length; position += 1) {
      if (condition[position] === "(") depth += 1;
      else if (condition[position] === ")") {
        depth -= 1;
        if (depth === 0) { position += 1; return condition.slice(start, position - 1); }
      }
    }
    return condition.slice(start);
  };
  const inParens = (): boolean => {
    skipSpace();
    if (condition[position] !== "(") {
      // A function such as selector(): unknown to Chromium 47, so false.
      while (position < condition.length && condition[position] !== "(" && !/\s/.test(condition[position] ?? "")) position += 1;
      if (condition[position] === "(") balanced();
      return false;
    }
    const inner = balanced().trim();
    if (inner.startsWith("(") || /^not[\s(]/i.test(inner)) return evaluateSupportsCondition(inner);
    const colon = inner.indexOf(":");
    if (colon < 0) return false;
    return declarationProblem(inner.slice(0, colon).trim(), inner.slice(colon + 1).trim()) === undefined;
  };
  if (keyword("not")) return !inParens();
  let result = inParens();
  while (position < condition.length) {
    if (keyword("and")) { const next = inParens(); result = result && next; }
    else if (keyword("or")) { const next = inParens(); result = result || next; }
    else break;
  }
  return result;
}

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const character of text) {
    if (character === "(") depth += 1;
    if (character === ")") depth -= 1;
    if (character === separator && depth === 0) { parts.push(current); current = ""; } else current += character;
  }
  parts.push(current);
  return parts;
}

function mediaQueryProblem(query: string): string | undefined {
  for (const match of query.matchAll(/\(([^()]*)\)/g)) {
    const body = match[1] ?? "";
    if (/[<>]/.test(body)) return "media range syntax (Chrome 104)";
    const name = (body.split(":")[0] ?? "").trim().toLowerCase();
    const feature = child(compatData["at-rules"].media, name.replace(/^(min|max)-/, "")) ?? child(compatData["at-rules"].media, name);
    if ((SUPPORT_OVERRIDES[`media:${name}`] ?? supported(feature)) === false) return `media feature ${name} (${addedIn(feature)})`;
  }
  return undefined;
}

export interface DroppedDeclaration {
  property: string;
  value: string;
  /** Selectors of the owning rule, whitespace-normalised. */
  selectors: string[];
  /** Enclosing @media conditions, outermost first. */
  media: string[];
  line: number | undefined;
  reason: string;
  /** "selector": the whole rule was discarded because of its selector list. */
  cause: "declaration" | "selector";
  /** Reason from a chromium47-ok marker comment, when the loss is accepted. */
  accepted?: string;
}

export interface AcceptanceMarker {
  line: number | undefined;
  reason: string;
  selector: string;
}

export interface DroppedBlock {
  description: string;
  line: number | undefined;
  reason: string;
}

export interface SurvivingDeclaration {
  property: string;
  selector: string;
  media: string[];
}

export interface Chromium47CssResult {
  css: string;
  droppedDeclarations: DroppedDeclaration[];
  droppedBlocks: DroppedBlock[];
  surviving: SurvivingDeclaration[];
  /** chromium47-ok markers on rules that lost nothing; remove them. */
  unusedMarkers: AcceptanceMarker[];
}

/*
 * A "chromium47-ok" comment, ideally "chromium47-ok: reason", accepts what
 * Chromium 47 discards from one rule. Place it inside the rule, after the
 * rule on the line where it ends, or on the line directly above it (the same
 * placements .claude/hooks/chromium47-css-check.mjs honours). Use it when the
 * legacy layout comes from other rules, which the fallback check cannot see.
 */
const ACCEPTANCE_MARKER = /^\s*chromium47-ok\b:?\s*(.*?)\s*$/s;

function markerReason(node: ChildNode | undefined): string | undefined {
  return node?.type === "comment" ? ACCEPTANCE_MARKER.exec(node.text)?.[1] : undefined;
}

function acceptanceFor(rule: Rule): string | undefined {
  for (const node of rule.nodes) {
    const inside = markerReason(node);
    if (inside !== undefined) return inside;
  }
  const next = rule.next();
  if (next?.source?.start?.line === rule.source?.end?.line && markerReason(next) !== undefined) return markerReason(next);
  const previous = rule.prev();
  const ruleLine = rule.source?.start?.line;
  // A comment trailing the previous rule belongs to that rule, not this one.
  const trailing = previous?.prev()?.source?.end?.line === previous?.source?.start?.line;
  return ruleLine !== undefined && !trailing && previous?.source?.end?.line === ruleLine - 1 ? markerReason(previous) : undefined;
}

function normalise(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** :root and html are the same element here; fallbacks may use either. */
function fallbackKey(selector: string): string {
  return selector === ":root" ? "html" : selector;
}

interface Context {
  media: string[];
  keyframes: boolean;
}

export function emulateChromium47Css(source: string): Chromium47CssResult {
  const root: Root = postcss.parse(source);
  const droppedDeclarations: DroppedDeclaration[] = [];
  const droppedBlocks: DroppedBlock[] = [];
  const surviving: SurvivingDeclaration[] = [];
  const unusedMarkers: AcceptanceMarker[] = [];

  const visitRule = (rule: Rule, context: Context) => {
    const selectors = rule.selectors.map(normalise);
    const selectorIssue = context.keyframes ? undefined
      : selectors.map(selectorProblem).find((issue) => issue !== undefined);
    const accepted = acceptanceFor(rule);
    let lostAnything = false;
    for (const node of [...rule.nodes]) {
      if (node.type === "rule" || node.type === "atrule") {
        droppedBlocks.push({ description: node.type === "rule" ? node.selector : `@${node.name} ${node.params}`, line: node.source?.start?.line, reason: "CSS nesting (Chrome 112)" });
        node.remove();
        continue;
      }
      if (node.type !== "decl") continue;
      const reason = selectorIssue ?? declarationProblem(node.prop, node.value);
      if (reason === undefined) {
        if (!context.keyframes) for (const selector of selectors) surviving.push({ property: node.prop.toLowerCase(), selector, media: context.media });
        continue;
      }
      lostAnything = true;
      if (!context.keyframes) {
        droppedDeclarations.push({
          property: node.prop.toLowerCase(), value: node.value, selectors, media: context.media, line: node.source?.start?.line, reason,
          cause: selectorIssue ? "selector" : "declaration", ...(accepted === undefined ? {} : { accepted }),
        });
      }
      if (!selectorIssue) node.remove();
    }
    if (accepted !== undefined && !lostAnything) unusedMarkers.push({ line: rule.source?.start?.line, reason: accepted, selector: selectors.join(", ") });
    if (selectorIssue) rule.remove();
  };

  const dropBlock = (atRule: AtRule, reason: string) => {
    droppedBlocks.push({ description: `@${atRule.name} ${normalise(atRule.params)}`, line: atRule.source?.start?.line, reason });
    atRule.remove();
  };

  const visitAtRule = (atRule: AtRule, context: Context) => {
    const name = atRule.name.toLowerCase();
    if (name === "supports") {
      if (evaluateSupportsCondition(atRule.params)) visitContainer(atRule, context);
      else dropBlock(atRule, "condition is false in Chromium 47");
      return;
    }
    if (name === "media") {
      const queries = splitTopLevel(atRule.params, ",");
      const problems = queries.map(mediaQueryProblem);
      const kept = queries.filter((_, index) => problems[index] === undefined);
      if (kept.length === 0) { dropBlock(atRule, problems.find((problem) => problem !== undefined) ?? "unsupported media query"); return; }
      if (kept.length !== queries.length) atRule.params = kept.map((query) => query.trim()).join(", ");
      visitContainer(atRule, { ...context, media: [...context.media, normalise(atRule.params)] });
      return;
    }
    if (name === "keyframes" || name === "-webkit-keyframes") { visitContainer(atRule, { ...context, keyframes: true }); return; }
    if (name.startsWith("-webkit-") || ["font-face", "page", "charset", "import", "namespace"].includes(name)) return;
    const feature = child(compatData["at-rules"] as unknown as Feature, name);
    if ((SUPPORT_OVERRIDES[`at-rule:${name}`] ?? supported(feature)) === false) { dropBlock(atRule, `@${name} (${addedIn(feature)})`); return; }
    if (atRule.nodes) visitContainer(atRule, context);
  };

  const visitContainer = (container: Container, context: Context) => {
    for (const node of [...(container.nodes ?? [])]) {
      if (node.type === "rule") visitRule(node, context);
      else if (node.type === "atrule") visitAtRule(node, context);
    }
  };

  visitContainer(root, { media: [], keyframes: false });
  return { css: root.toString(), droppedDeclarations, droppedBlocks, surviving, unusedMarkers };
}

function unprefixed(property: string): string {
  const name = VENDOR_PREFIX.exec(property)?.[2] ?? property;
  // word-wrap is the legacy name of overflow-wrap.
  return name === "word-wrap" ? "overflow-wrap" : name;
}

function relatedProperties(first: string, second: string): boolean {
  const a = unprefixed(first);
  const b = unprefixed(second);
  return a === b || a.startsWith(`${b}-`) || b.startsWith(`${a}-`);
}

export interface MissingFallback extends DroppedDeclaration {
  /** Selectors of the rule for which no surviving declaration was found. */
  uncovered: string[];
}

/**
 * Lists discarded declarations with no surviving declaration of the same (or
 * a shorthand-related) property for the same selector, either at the top
 * level or under the same @media conditions. Blocks Chromium 47 skips as a
 * whole (@supports, unsupported @media) are enhancement layers by
 * construction and are not examined. Rules carrying a chromium47-ok marker
 * and the caller's purely cosmetic properties are skipped.
 */
export function findMissingFallbacks(result: Chromium47CssResult, options: { cosmeticProperties?: readonly string[] } = {}): MissingFallback[] {
  const cosmetic = new Set(options.cosmeticProperties ?? []);
  const index = new Map<string, SurvivingDeclaration[]>();
  for (const declaration of result.surviving) {
    const key = fallbackKey(declaration.selector);
    const list = index.get(key);
    if (list) list.push(declaration); else index.set(key, [declaration]);
  }
  const missing: MissingFallback[] = [];
  for (const dropped of result.droppedDeclarations) {
    // Custom property definitions need no fallback; their uses are checked.
    if (dropped.property.startsWith("--") || dropped.accepted !== undefined) continue;
    if (dropped.cause === "declaration" && cosmetic.has(unprefixed(dropped.property))) continue;
    // Grid item/track properties are inert: no grid container can exist.
    if (dropped.cause === "declaration" && /^grid(-|$)/.test(dropped.property)) continue;
    const media = dropped.media.join(" && ");
    const uncovered = dropped.selectors.filter((selector) => {
      // :focus-visible rules are paired with a separate :focus rule.
      const lookup = dropped.cause === "selector" ? selector.replace(/:focus-visible/g, ":focus") : selector;
      if (dropped.cause === "selector" && lookup === selector) return true;
      return !(index.get(fallbackKey(lookup)) ?? []).some((candidate) => relatedProperties(candidate.property, dropped.property)
        && (candidate.media.length === 0 || candidate.media.join(" && ") === media));
    });
    if (uncovered.length > 0) missing.push({ ...dropped, uncovered });
  }
  return missing;
}
