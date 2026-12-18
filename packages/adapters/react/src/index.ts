export {
  NATIVE_HTML_TAG_PATTERN,
  collectNativeJsxElements,
  computeReactElementFingerprint,
  inferOxcLang,
  isNativeJsxElement,
  parseReactSource,
  type CollectedNativeJsxElement,
  type OxcParserLang,
  type ParsedReactSource,
  type ReactElementContext,
} from "./ast.js";

export {
  instrumentReactSource,
  type InstrumentReactOptions,
  type InstrumentReactResult,
} from "./instrument.js";

export {
  ReactAstLocator,
  TAILWIND_RESPONSIVE_PREFIXES,
  analyzeReactNodeCapability,
  createReactSyntaxValidator,
  type AnalyzeReactCapabilityOptions,
  type ReactAstLocatorOptions,
  type TailwindResponsivePrefix,
} from "./locator.js";

export {
  extractReactOwnerChain,
  getReactFiberFromElement,
  inspectReactDomElement,
  sanitizePropsShape,
  type InspectReactElementContext,
  type InspectReactElementResult,
  type ReactComponentTypeLike,
  type ReactFiberLike,
} from "./runtime.js";
