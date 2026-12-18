export {
  instrumentVueSfc,
  collectVueNativeElements,
  normalizeVueFilePath,
  type InstrumentVueOptions,
  type InstrumentVueResult,
  type VueNativeElementRecord,
  type CollectVueElementsResult,
} from "./instrument.js";

export {
  VueAstLocator,
  analyzeVueNodeCapability,
  createVueSyntaxValidator,
  escapeVueTemplateText,
  VUE_TAILWIND_RESPONSIVE_PREFIXES,
  VUE_FAST_PATH_UNSUPPORTED_MESSAGE,
  VUE_V01_LOCATOR_ONLY_REASON,
  type AnalyzeVueCapabilityOptions,
  type VueTailwindResponsivePrefix,
} from "./locator.js";

export {
  isVueComponentInstance,
  isVueVNode,
  getVueVNode,
  getVueParentComponent,
  sanitizeVuePropsShape,
  extractVueOwnerChain,
  inspectVueDomElement,
  type VueInternalComponentType,
  type VueInternalVNode,
  type VueInternalComponentInstance,
  type VueInspectContext,
  type VueInspectResult,
} from "./runtime.js";
