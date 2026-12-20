export {
  assertLoopbackRequest,
  isLoopbackAddress,
  isLoopbackHostHeader,
  type LoopbackCheckResult,
  type LoopbackRequestLike,
} from "./security.js";

export {
  HMR_BRIDGE_EVENT_NAME,
  HMR_BRIDGE_PUBLIC_PATH,
  HMR_BRIDGE_READY_EVENT_NAME,
  HMR_BRIDGE_VIRTUAL_ID,
  HMR_FILE_VERSIONS_EVENT,
  generateHmrBridgeCode,
} from "./hmr-bridge.js";

export {
  API_PUBLIC_PREFIX,
  BOOT_SCRIPT_PUBLIC_PATH,
  createPevMiddleware,
  type PevMiddlewareOptions,
} from "./middleware.js";

export {
  pevVitePlugin,
  type PevVitePluginOptions,
} from "./plugin.js";
